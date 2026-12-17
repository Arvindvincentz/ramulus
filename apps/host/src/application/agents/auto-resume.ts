// Host-authoritative Automatic Disconnect & Restart Resume Coordinator.
//
// Owns both recovery triggers:
// 1. Host startup after graceful restart, upgrade, or unexpected crash (`onHostStarted`).
// 2. Live runtime disconnect (`transport_lost`), system sleep/wake (`power_resume` / clock-drift),
//    and executor readiness recovery (`onTurnFinished`, `onPowerResume`, `onExecutorsUpdated`).
//
// Recovery pipeline preserves Ramulus's honest recovery guarantees:
// - Never resumes explicit user stops (`user_stop`) or archive stops (`archive`).
// - Never bypasses human permission approvals or questions (`interruptedWaitingForHuman`).
// - Always runs non-destructive `reconcileUnknown(mode: "check")` first on `unknown` turns so
//   already-completed native replies are backfilled without sending a redundant resume turn.
// - Enforces freshness TTL, deterministic idempotent commandIds, persisted crash-loop circuit
//   breaking, per-Agent overrides, DAG bottom-up child-before-parent ordering, and staggered
//   concurrency (`maxConcurrent`).
import {
  type Agent,
  type AttachmentRef,
  type AutoResumeSettings,
  type AutoResumeState,
  type AutoResumeTier,
  type AutoResumeTrigger,
  autoResumeCommandId,
  buildAutoResumePrompt,
  effectiveAgentAutoResumeMode,
  inferTurnInterruptionKind,
  isAutoResumableInterruption,
  isNativeSubagent,
  type Mention,
  pendingFollowUps,
  type Turn,
} from "@ramulus/core";
import type { Repo } from "../../storage/repo.ts";
import type { NotificationService } from "../notifications.ts";
import type { Scheduler } from "../scheduling/scheduler.ts";
import type { Executors } from "./executors.ts";
import { hasComputerLiveInput } from "./interrupted-carry.ts";
import type { AgentRuntime } from "./runtime.ts";

export interface AutoResumeOverrides extends Partial<AutoResumeSettings> {
  /** Convenience test/env toggle; `false` forces effective mode to `"off"`. */
  enabled?: boolean;
  /** Backoff schedule (ms) used for live `transport_lost` disconnect retries. */
  liveBackoffMs?: readonly number[];
  /** Stagger interval (ms) between concurrent startup launches. */
  staggerMs?: number;
  /** Interval (ms) for wall-clock drift sleep/wake detection (`0` disables timer). */
  clockDriftCheckMs?: number;
  /** Threshold (ms) of unexpected wall-clock jump treated as system sleep/wake. */
  clockDriftThresholdMs?: number;
}

export interface AutoResumeCoordinatorDeps {
  repo: Repo;
  runtime: AgentRuntime;
  scheduler: Scheduler;
  executors: Executors;
  notifications: NotificationService;
  hostId: string;
  now?: () => number;
  overrides?: AutoResumeOverrides;
}

interface ScheduledEntry {
  agentId: string;
  rootTurnId: string;
  trigger: AutoResumeTrigger;
  tier: AutoResumeTier;
  toolNames: string[];
  attempt: number;
  maxAttempts: number;
  backoffIndex: number;
  runAt: number;
  timer: ReturnType<typeof setTimeout> | null;
}

const DEFAULT_LIVE_BACKOFF_MS: readonly number[] = [5_000, 15_000, 45_000, 120_000];
const DEFAULT_STAGGER_MS = 1_200;
const DEFAULT_CLOCK_DRIFT_CHECK_MS = 5_000;
const DEFAULT_CLOCK_DRIFT_THRESHOLD_MS = 15_000;

export class AutoResumeCoordinator {
  private readonly repo: Repo;
  private readonly runtime: AgentRuntime;
  private readonly scheduler: Scheduler;
  private readonly executors: Executors;
  private readonly notifications: NotificationService;
  private readonly hostId: string;
  private readonly now: () => number;
  private readonly overrides: AutoResumeOverrides;
  private readonly liveBackoffMs: readonly number[];
  private readonly staggerMs: number;
  private readonly clockDriftCheckMs: number;
  private readonly clockDriftThresholdMs: number;

  private readonly scheduled = new Map<string, ScheduledEntry>();
  /** Parent coordinators deferred until their recovering child Assignments are back to running/settled. */
  private readonly deferredParents = new Map<string, { trigger: AutoResumeTrigger; childAgentIds: Set<string> }>();
  private readonly inFlight = new Set<string>();
  private readonly readyQueue: string[] = [];
  private staggerTimer: ReturnType<typeof setTimeout> | null = null;
  private clockDriftTimer: ReturnType<typeof setInterval> | null = null;
  private lastClockTickAt = 0;
  private closed = false;

  constructor(deps: AutoResumeCoordinatorDeps) {
    this.repo = deps.repo;
    this.runtime = deps.runtime;
    this.scheduler = deps.scheduler;
    this.executors = deps.executors;
    this.notifications = deps.notifications;
    this.hostId = deps.hostId;
    this.now = deps.now ?? Date.now;
    this.overrides = deps.overrides ?? {};
    this.liveBackoffMs = deps.overrides?.liveBackoffMs ?? DEFAULT_LIVE_BACKOFF_MS;
    this.staggerMs = deps.overrides?.staggerMs ?? DEFAULT_STAGGER_MS;
    this.clockDriftCheckMs = deps.overrides?.clockDriftCheckMs ?? DEFAULT_CLOCK_DRIFT_CHECK_MS;
    this.clockDriftThresholdMs = deps.overrides?.clockDriftThresholdMs ?? DEFAULT_CLOCK_DRIFT_THRESHOLD_MS;
  }

  /** Effective global AutoResumeSettings merged with any runtime overrides. */
  settings(): AutoResumeSettings {
    const base = this.repo.autoResumeSettings();
    const ov = this.overrides;
    if (ov.enabled === false) return { ...base, mode: "off" };
    return {
      mode: ov.mode ?? base.mode,
      onHostRestart: ov.onHostRestart ?? base.onHostRestart,
      onLiveDisconnect: ov.onLiveDisconnect ?? base.onLiveDisconnect,
      freshnessWindowMs: ov.freshnessWindowMs ?? base.freshnessWindowMs,
      graceDelayMs: ov.graceDelayMs ?? base.graceDelayMs,
      maxAttempts: ov.maxAttempts ?? base.maxAttempts,
      crashLoopWindowMs: ov.crashLoopWindowMs ?? base.crashLoopWindowMs,
      maxConcurrent: ov.maxConcurrent ?? base.maxConcurrent,
      allowExpiredContextCarry: ov.allowExpiredContextCarry ?? base.allowExpiredContextCarry,
    };
  }

  /** Starts wall-clock sleep/wake drift detection and scans for Host-restart recovery candidates. */
  onHostStarted(): void {
    if (this.closed) return;
    this.startClockDriftMonitor();
    const cfg = this.settings();
    if (!cfg.onHostRestart) return;
    this.scanCandidates("host_restart");
  }

  /** Called when a turn finishes or disconnects live inside a running Host. */
  onTurnFinished(agentId: string, turn: Turn): void {
    if (this.closed) return;

    // 1. If a recovered child settled (in any terminal/non-running state), release any deferred parent coordinator.
    if (turn.status !== "running") {
      this.releaseDeferredParentsForChild(agentId);
    }

    // 2. Normal completion clears active auto-resume ledger cleanly.
    if (turn.status === "completed") {
      const ag = this.repo.agent(agentId);
      if (
        ag?.autoResumeState &&
        (ag.autoResumeState.status === "resuming" || ag.autoResumeState.status === "resumed")
      ) {
        this.runtime.setAutoResumeState(agentId, null);
      }
      return;
    }

    const cfg = this.settings();

    // 3. Handle failed auto-resume turn (e.g., transient start failure or session_expired).
    if (turn.status === "failed" && turn.origin === "auto_resume") {
      this.handleAutoResumeTurnFailed(agentId, turn, cfg);
      return;
    }

    // 4. Live transport loss during an active turn.
    const kind = inferTurnInterruptionKind(turn);
    if (kind === "transport_lost" && cfg.onLiveDisconnect) {
      this.evaluateAndScheduleAgent(agentId, "transport_lost", { useBackoff: true });
    }
  }

  /** Called when Desktop `powerMonitor` signals wake/unlock or Host detects a sleep wall-clock jump. */
  onPowerResume(_source: "desktop_ipc" | "clock_drift" = "desktop_ipc"): { woken: number; scheduled: number } {
    if (this.closed) return { woken: 0, scheduled: 0 };
    const cfg = this.settings();
    if (!cfg.onLiveDisconnect && !cfg.onHostRestart) return { woken: 0, scheduled: 0 };

    const now = this.now();
    let woken = 0;

    // 1. Accelerate any backoff-waiting scheduled entries to the short grace delay (or immediate).
    const fastRunAt = now + Math.min(cfg.graceDelayMs, 1_500);
    for (const entry of this.scheduled.values()) {
      if (entry.runAt > fastRunAt) {
        entry.trigger = "power_resume";
        entry.backoffIndex = 0;
        entry.runAt = fastRunAt;
        this.armEntryTimer(entry);
        this.persistState(entry.agentId, {
          rootTurnId: entry.rootTurnId,
          trigger: entry.trigger,
          tier: entry.tier,
          status: "scheduled",
          attempt: entry.attempt,
          maxAttempts: entry.maxAttempts,
          scheduledAt: now,
          runAt: entry.runAt,
          updatedAt: now,
          reason: null,
          ...(entry.toolNames.length > 0 ? { toolNames: entry.toolNames } : {}),
        });
        woken += 1;
      }
    }

    // 2. Re-scan recently disconnected/skipped agents (e.g. skipped while offline or executor unavailable).
    const beforeCount = this.scheduled.size;
    if (cfg.onLiveDisconnect) {
      this.scanCandidates("power_resume");
    }
    const newlyScheduled = Math.max(0, this.scheduled.size - beforeCount);
    return { woken, scheduled: newlyScheduled };
  }

  /** Re-evaluates agents that were skipped solely because their executor was not ready yet (preserving DAG order). */
  onExecutorsUpdated(): void {
    if (this.closed) return;
    const cfg = this.settings();
    if (!cfg.onHostRestart && !cfg.onLiveDisconnect) return;
    const hasReadySkipped = this.repo
      .agents()
      .some(
        (agent) =>
          !agent.archived &&
          !isNativeSubagent(agent) &&
          agent.autoResumeState?.status === "skipped" &&
          agent.autoResumeState.reason === "executor_unavailable" &&
          (this.executors.info(agent.executor)?.readiness.status === "ready" ||
            this.executors.info(agent.executor)?.readiness.status === "partial"),
      );
    if (hasReadySkipped) {
      this.scanCandidates("host_restart");
    }
  }

  /**
   * Cancels pending auto-resume work silently when a user/operator takes explicit action
   * (`agent.send`, `agent.stop`, `agent.archive`, `agent.reconcileUnknown`, `workRun.*`, etc.).
   */
  onManualActivity(agentId: string): void {
    const entry = this.scheduled.get(agentId);
    if (entry) {
      if (entry.timer) clearTimeout(entry.timer);
      this.scheduled.delete(agentId);
    }
    this.removeFromReadyQueue(agentId);
    this.deferredParents.delete(agentId);
    this.releaseDeferredParentsForChild(agentId);
    const ag = this.repo.agent(agentId);
    if (ag?.autoResumeState && (ag.autoResumeState.status === "scheduled" || ag.autoResumeState.status === "skipped")) {
      this.runtime.setAutoResumeState(agentId, null);
    }
  }

  /** Re-evaluates or cancels an Agent's pending auto-resume when its per-conversation override changes. */
  onAgentOverrideChanged(agentId: string): void {
    if (this.closed) return;
    const agent = this.repo.agent(agentId);
    if (!agent) return;
    const effective = effectiveAgentAutoResumeMode(this.settings(), agent.autoResume);
    if (effective === "off") {
      this.cancel(agentId);
    }
  }

  /** Explicit operator command: cancel one Agent's pending auto-resume, or all pending entries. */
  cancel(agentId?: string): { cancelled: number } {
    const targets = agentId ? [agentId] : [...new Set([...this.scheduled.keys(), ...this.deferredParents.keys()])];
    let cancelled = 0;
    const now = this.now();
    for (const id of targets) {
      const entry = this.scheduled.get(id);
      const deferred = this.deferredParents.get(id);
      if (entry) {
        if (entry.timer) clearTimeout(entry.timer);
        this.scheduled.delete(id);
        this.removeFromReadyQueue(id);
        this.persistState(id, {
          rootTurnId: entry.rootTurnId,
          trigger: entry.trigger,
          tier: entry.tier,
          status: "cancelled",
          attempt: entry.attempt,
          maxAttempts: entry.maxAttempts,
          scheduledAt: now,
          runAt: null,
          updatedAt: now,
          reason: "cancelled_by_user",
          ...(entry.toolNames.length > 0 ? { toolNames: entry.toolNames } : {}),
        });
        cancelled += 1;
      } else if (deferred) {
        this.deferredParents.delete(id);
        const ag = this.repo.agent(id);
        if (ag?.autoResumeState) {
          this.persistState(id, {
            ...ag.autoResumeState,
            status: "cancelled",
            runAt: null,
            updatedAt: now,
            reason: "cancelled_by_user",
          });
        }
        cancelled += 1;
      } else {
        const ag = this.repo.agent(id);
        if (ag?.autoResumeState?.status === "scheduled") {
          this.persistState(id, {
            ...ag.autoResumeState,
            status: "cancelled",
            runAt: null,
            updatedAt: now,
            reason: "cancelled_by_user",
          });
          cancelled += 1;
        }
      }
      this.releaseDeferredParentsForChild(id);
    }
    return { cancelled };
  }

  /** Explicit operator command: skip countdown/backoff and trigger scheduled auto-resume immediately. */
  triggerNow(agentId?: string): { triggered: number } {
    if (this.closed) return { triggered: 0 };
    const targets = agentId ? [agentId] : [...this.scheduled.keys()];
    let triggered = 0;
    for (const id of targets) {
      const entry = this.scheduled.get(id);
      if (!entry) continue;
      if (entry.timer) {
        clearTimeout(entry.timer);
        entry.timer = null;
      }
      entry.runAt = this.now();
      this.enqueueReady(id);
      triggered += 1;
    }
    if (triggered > 0) this.pumpReadyQueue();
    return { triggered };
  }

  /** Releases all timers cleanly during Host shutdown. */
  close(): void {
    this.closed = true;
    for (const entry of this.scheduled.values()) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.timer = null;
    }
    this.scheduled.clear();
    this.deferredParents.clear();
    this.readyQueue.length = 0;
    if (this.staggerTimer) {
      clearTimeout(this.staggerTimer);
      this.staggerTimer = null;
    }
    if (this.clockDriftTimer) {
      clearInterval(this.clockDriftTimer);
      this.clockDriftTimer = null;
    }
  }

  // ── Scanning & DAG Ordering ──

  private scanCandidates(defaultTrigger: AutoResumeTrigger): void {
    const agents = this.repo.agents().filter((a) => !a.archived && !isNativeSubagent(a));
    if (agents.length === 0) return;

    // Build parent → child map from Orchestration assignments so children always recover before parents.
    const assignments = this.repo.assignments();
    const childrenByParent = new Map<string, Set<string>>();
    const parentByChild = new Map<string, string>();
    const depthByAgent = new Map<string, number>();

    for (const asgn of assignments) {
      // Skip completed historical assignments and remote-host children (never trigger local onTurnFinished).
      if (asgn.status === "completed") continue;
      const childId = asgn.toAgent?.agentId;
      if (!childId || asgn.toAgent?.hostId !== asgn.fromAgent.hostId) continue;
      if (!this.repo.agent(childId)) continue;
      const parentId = asgn.fromAgent.agentId;
      if (parentId === "operator") continue;
      const set = childrenByParent.get(parentId) ?? new Set<string>();
      set.add(childId);
      childrenByParent.set(parentId, set);
      parentByChild.set(childId, parentId);
    }

    const computeDepth = (agentId: string, seen = new Set<string>()): number => {
      const cached = depthByAgent.get(agentId);
      if (cached !== undefined) return cached;
      if (seen.has(agentId)) return 0;
      seen.add(agentId);
      const ag = this.repo.agent(agentId);
      const parentId = ag?.parentId ?? ag?.spawnedByAgentId ?? parentByChild.get(agentId) ?? null;
      const depth = parentId ? 1 + computeDepth(parentId, seen) : 0;
      depthByAgent.set(agentId, depth);
      return depth;
    };

    // Deepest leaf children first, standalone agents next, parent coordinators last.
    const sorted = [...agents].sort((a, b) => computeDepth(b.id) - computeDepth(a.id) || b.updatedAt - a.updatedAt);

    // Track which agents are eligible so we can defer any parent coordinator waiting on recovering children.
    const scheduledChildSet = new Set<string>();

    for (const agent of sorted) {
      if (this.scheduled.has(agent.id) || this.inFlight.has(agent.id)) {
        scheduledChildSet.add(agent.id);
        continue;
      }
      const childIds = childrenByParent.get(agent.id);
      const recoveringChildren = childIds
        ? [...childIds].filter((cid) => scheduledChildSet.has(cid) || this.runtime.isActive(cid))
        : [];

      if (recoveringChildren.length > 0 && this.hasRecoverableWork(agent)) {
        // Defer parent coordinator only when it is actually eligible to resume.
        const plan = this.inspectAgentEligibility(agent, defaultTrigger);
        if (plan.kind === "eligible") {
          this.deferredParents.set(agent.id, {
            trigger: defaultTrigger,
            childAgentIds: new Set(recoveringChildren),
          });
          const now = this.now();
          this.persistState(agent.id, {
            rootTurnId: plan.rootTurnId,
            trigger: plan.trigger,
            tier: plan.tier,
            status: "scheduled",
            attempt: plan.priorAttempts,
            maxAttempts: plan.maxAttempts,
            scheduledAt: now,
            runAt: null,
            updatedAt: now,
            reason: "waiting_for_child_workers",
            ...(plan.toolNames.length > 0 ? { toolNames: plan.toolNames } : {}),
          });
        }
        continue;
      }

      if (this.evaluateAndScheduleAgent(agent.id, defaultTrigger, { useBackoff: false })) {
        scheduledChildSet.add(agent.id);
      }
    }
  }

  private hasRecoverableWork(agent: Agent): boolean {
    if (this.scheduler.heldRunForAgent(agent.id)) return true;
    const latest = this.repo.latestTurn(agent.id);
    if (!latest) return false;
    if (latest.status !== "interrupted" && latest.status !== "unknown") return false;
    return isAutoResumableInterruption(inferTurnInterruptionKind(latest));
  }

  private releaseDeferredParentsForChild(childAgentId: string): void {
    for (const [parentId, deferred] of [...this.deferredParents.entries()]) {
      if (!deferred.childAgentIds.has(childAgentId)) continue;
      deferred.childAgentIds.delete(childAgentId);
      if (deferred.childAgentIds.size === 0) {
        this.deferredParents.delete(parentId);
        this.evaluateAndScheduleAgent(parentId, deferred.trigger, { useBackoff: false });
      }
    }
  }

  // ── Eligibility & Scheduling ──

  private inspectAgentEligibility(
    agent: Agent,
    defaultTrigger: AutoResumeTrigger,
  ):
    | { kind: "none" }
    | {
        kind: "skip";
        rootTurnId: string;
        trigger: AutoResumeTrigger;
        tier: AutoResumeTier;
        attempt: number;
        maxAttempts: number;
        reason: string;
        notify?: boolean;
        toolNames?: string[];
      }
    | {
        kind: "exhausted";
        rootTurnId: string;
        trigger: AutoResumeTrigger;
        tier: AutoResumeTier;
        attempt: number;
        maxAttempts: number;
        reason: string;
        toolNames?: string[];
      }
    | {
        kind: "eligible";
        rootTurnId: string;
        trigger: AutoResumeTrigger;
        tier: AutoResumeTier;
        priorAttempts: number;
        maxAttempts: number;
        toolNames: string[];
      } {
    const cfg = this.settings();
    const effectiveMode = effectiveAgentAutoResumeMode(cfg, agent.autoResume);
    if (effectiveMode === "off") return { kind: "none" };
    if (agent.archived || isNativeSubagent(agent)) return { kind: "none" };
    if (this.runtime.isActive(agent.id) || this.runtime.isStarting(agent.id)) return { kind: "none" };

    const now = this.now();
    const ws = this.repo.workspace(agent.workspaceId);

    // Check held interactive run first (Tier A — never sent to native CLI before restart).
    const heldRun = this.scheduler.heldRunForAgent(agent.id);
    const allTurns = this.repo.turns(agent.id);
    const latestTurn = allTurns.at(-1) ?? null;

    // Does the agent have an unresolved unknown/interrupted turn from disconnect/restart,
    // or a transient failed auto-resume turn eligible for backoff retry?
    const inferredKind = latestTurn ? inferTurnInterruptionKind(latestTurn) : null;
    const isTransientFailedAutoResume = (() => {
      if (!latestTurn || latestTurn.status !== "failed" || latestTurn.origin !== "auto_resume") return false;
      const errItem = [...this.repo.itemsForTurns(agent.id, [latestTurn.id], false)]
        .reverse()
        .find((i) => i.kind === "error");
      const code = errItem?.code ?? "start_failed";
      if (code === "transport_lost" || code === "start_failed" || code === "network_error" || code === "overloaded") {
        return true;
      }
      if (code === "session_expired" && cfg.allowExpiredContextCarry && !agent.nativeRef) return true;
      return false;
    })();
    const resumableTurn =
      latestTurn &&
      (((latestTurn.status === "interrupted" || latestTurn.status === "unknown") &&
        isAutoResumableInterruption(inferredKind)) ||
        isTransientFailedAutoResume);

    if (!resumableTurn && !heldRun) {
      return { kind: "none" };
    }

    // If only a held run exists (previous turn completed cleanly before restart):
    if (!resumableTurn && heldRun) {
      const heldAge = now - (heldRun.run.createdAt || now);
      if (heldAge > cfg.freshnessWindowMs) return { kind: "none" };
      if (!ws || ws.unavailable) {
        return {
          kind: "skip",
          rootTurnId: heldRun.run.id,
          trigger: defaultTrigger,
          tier: "not_dispatched",
          attempt: 0,
          maxAttempts: cfg.maxAttempts,
          reason: "workspace_unavailable",
        };
      }
      const execInfo = this.executors.info(agent.executor);
      if (!execInfo || (execInfo.readiness.status !== "ready" && execInfo.readiness.status !== "partial")) {
        return {
          kind: "skip",
          rootTurnId: heldRun.run.id,
          trigger: defaultTrigger,
          tier: "not_dispatched",
          attempt: 0,
          maxAttempts: cfg.maxAttempts,
          reason: "executor_unavailable",
        };
      }
      return {
        kind: "eligible",
        rootTurnId: heldRun.run.id,
        trigger: defaultTrigger,
        tier: "not_dispatched",
        priorAttempts: 0,
        maxAttempts: cfg.maxAttempts,
        toolNames: [],
      };
    }

    // Resumable interrupted/unknown turn!
    if (!latestTurn) return { kind: "none" };
    const turn = latestTurn;
    const trigger: AutoResumeTrigger =
      defaultTrigger === "power_resume"
        ? "power_resume"
        : inferredKind === "transport_lost"
          ? "transport_lost"
          : inferredKind === "host_crash"
            ? "host_crash"
            : "host_restart";

    const interruptedAt = turn.endedAt ?? turn.startedAt;
    if (now - interruptedAt > cfg.freshnessWindowMs) {
      return { kind: "none" };
    }

    // Determine root turn anchoring the retry chain.
    const rootTurnId = turn.autoResumeOfTurnId ?? turn.id;
    const priorAutoTurns = allTurns.filter((t) => t.autoResumeOfTurnId === rootTurnId);
    const persistedAttempts = agent.autoResumeState?.rootTurnId === rootTurnId ? agent.autoResumeState.attempt : 0;
    const priorAttempts = Math.max(priorAutoTurns.length, persistedAttempts);

    // If the operator already explicitly cancelled this exact interruption chain, respect it.
    if (agent.autoResumeState?.rootTurnId === rootTurnId && agent.autoResumeState.status === "cancelled") {
      return { kind: "none" };
    }

    // Neither a replay nor an automatic continuation can restore a Live grant.
    if (hasComputerLiveInput(this.repo.itemsForTurns(agent.id, [turn.id], false))) return { kind: "none" };

    // Classify tier.
    const originalRun = this.scheduler.runRecordForTurn(turn.id);
    const wasNeverDispatched =
      turn.status === "interrupted" &&
      (turn.nativeDispatched === false ||
        (originalRun !== null && originalRun.run.dispatchAt === null) ||
        (turn.message?.includes("before dispatch") ?? false) ||
        (turn.message?.includes("before this turn started") ?? false));

    const toolNames = turn.interruptedToolNames ?? agent.autoResumeState?.toolNames ?? [];
    const tier: AutoResumeTier = isTransientFailedAutoResume
      ? (agent.autoResumeState?.tier ?? "clean_interrupted")
      : wasNeverDispatched
        ? "not_dispatched"
        : turn.status === "interrupted" && !turn.interruptedWithOpenTool
          ? "clean_interrupted"
          : "unknown_aggressive";

    // Hard redline 1: Never bypass human approval or question prompts.
    if (turn.interruptedWaitingForHuman) {
      return {
        kind: "skip",
        rootTurnId,
        trigger,
        tier,
        attempt: priorAttempts,
        maxAttempts: cfg.maxAttempts,
        reason: "awaiting_human",
        notify: true,
        toolNames,
      };
    }

    // Hard redline 2: Crash-loop circuit breaker (a dispatched auto-resumed turn died again quickly).
    if (turn.origin === "auto_resume" && !isTransientFailedAutoResume && turn.endedAt != null) {
      const lifetimeMs = Math.max(0, turn.endedAt - turn.startedAt);
      if (lifetimeMs < cfg.crashLoopWindowMs) {
        return {
          kind: "exhausted",
          rootTurnId,
          trigger,
          tier,
          attempt: Math.max(1, priorAttempts),
          maxAttempts: cfg.maxAttempts,
          reason: "crash_loop_detected",
          toolNames,
        };
      }
    }

    // Hard redline 3: Attempt budget exhausted.
    if (priorAttempts >= cfg.maxAttempts) {
      return {
        kind: "exhausted",
        rootTurnId,
        trigger,
        tier,
        attempt: priorAttempts,
        maxAttempts: cfg.maxAttempts,
        reason: "max_attempts_reached",
        toolNames,
      };
    }

    // Pre-flight environment checks.
    if (!ws || ws.unavailable) {
      return {
        kind: "skip",
        rootTurnId,
        trigger,
        tier,
        attempt: priorAttempts,
        maxAttempts: cfg.maxAttempts,
        reason: "workspace_unavailable",
        toolNames,
      };
    }
    const execInfo = this.executors.info(agent.executor);
    if (!execInfo || (execInfo.readiness.status !== "ready" && execInfo.readiness.status !== "partial")) {
      return {
        kind: "skip",
        rootTurnId,
        trigger,
        tier,
        attempt: priorAttempts,
        maxAttempts: cfg.maxAttempts,
        reason: "executor_unavailable",
        toolNames,
      };
    }
    if (tier !== "not_dispatched") {
      const adapter = this.executors.adapter(agent.executor);
      const canResume = Boolean(adapter?.capabilities().resume && agent.nativeRef);
      if (!canResume && !cfg.allowExpiredContextCarry) {
        return {
          kind: "skip",
          rootTurnId,
          trigger,
          tier,
          attempt: priorAttempts,
          maxAttempts: cfg.maxAttempts,
          reason: "not_resumable",
          toolNames,
        };
      }
    }

    return {
      kind: "eligible",
      rootTurnId,
      trigger,
      tier,
      priorAttempts,
      maxAttempts: cfg.maxAttempts,
      toolNames,
    };
  }

  private evaluateAndScheduleAgent(
    agentId: string,
    defaultTrigger: AutoResumeTrigger,
    opts: { useBackoff: boolean; backoffIndex?: number },
  ): boolean {
    if (this.closed || this.inFlight.has(agentId)) return false;
    const agent = this.repo.agent(agentId);
    if (!agent) return false;
    const result = this.inspectAgentEligibility(agent, defaultTrigger);
    const now = this.now();

    if (result.kind === "none") return false;
    if (result.kind === "skip") {
      const prev = agent.autoResumeState;
      const unchanged =
        prev?.rootTurnId === result.rootTurnId && prev.status === "skipped" && prev.reason === result.reason;
      if (!unchanged) {
        this.persistState(agentId, {
          rootTurnId: result.rootTurnId,
          trigger: result.trigger,
          tier: result.tier,
          status: "skipped",
          attempt: result.attempt,
          maxAttempts: result.maxAttempts,
          scheduledAt: now,
          runAt: null,
          updatedAt: now,
          reason: result.reason,
          ...(result.toolNames?.length ? { toolNames: result.toolNames } : {}),
        });
        if (result.notify) {
          this.notifySkippedOrExhausted(agent, result.reason, false);
        }
      }
      return false;
    }
    if (result.kind === "exhausted") {
      const prev = agent.autoResumeState;
      const unchanged =
        prev?.rootTurnId === result.rootTurnId && prev.status === "exhausted" && prev.reason === result.reason;
      if (!unchanged) {
        this.persistState(agentId, {
          rootTurnId: result.rootTurnId,
          trigger: result.trigger,
          tier: result.tier,
          status: "exhausted",
          attempt: result.attempt,
          maxAttempts: result.maxAttempts,
          scheduledAt: now,
          runAt: null,
          updatedAt: now,
          reason: result.reason,
          ...(result.toolNames?.length ? { toolNames: result.toolNames } : {}),
        });
        this.notifySkippedOrExhausted(agent, result.reason, true);
      }
      return false;
    }

    const cfg = this.settings();
    const backoffIndex = opts.backoffIndex ?? 0;
    const delayMs = opts.useBackoff
      ? (this.liveBackoffMs[Math.min(backoffIndex, this.liveBackoffMs.length - 1)] ?? cfg.graceDelayMs)
      : cfg.graceDelayMs;
    const runAt = now + Math.max(0, delayMs);

    const existing = this.scheduled.get(agentId);
    if (existing?.timer) clearTimeout(existing.timer);

    const entry: ScheduledEntry = {
      agentId,
      rootTurnId: result.rootTurnId,
      trigger: result.trigger,
      tier: result.tier,
      toolNames: result.toolNames,
      attempt: result.priorAttempts,
      maxAttempts: result.maxAttempts,
      backoffIndex,
      runAt,
      timer: null,
    };
    this.scheduled.set(agentId, entry);
    this.persistState(agentId, {
      rootTurnId: entry.rootTurnId,
      trigger: entry.trigger,
      tier: entry.tier,
      status: "scheduled",
      attempt: entry.attempt,
      maxAttempts: entry.maxAttempts,
      scheduledAt: now,
      runAt,
      updatedAt: now,
      reason: null,
      ...(entry.toolNames.length > 0 ? { toolNames: entry.toolNames } : {}),
    });
    this.armEntryTimer(entry);
    return true;
  }

  private armEntryTimer(entry: ScheduledEntry): void {
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    const waitMs = Math.max(0, entry.runAt - this.now());
    entry.timer = setTimeout(() => {
      entry.timer = null;
      if (this.closed || this.scheduled.get(entry.agentId) !== entry) return;
      try {
        this.enqueueReady(entry.agentId);
        this.pumpReadyQueue();
      } catch (err) {
        console.error(`[auto-resume] timer dispatch failed (${entry.agentId}):`, err);
      }
    }, waitMs);
    entry.timer.unref?.();
  }

  private enqueueReady(agentId: string): void {
    if (!this.readyQueue.includes(agentId)) {
      this.readyQueue.push(agentId);
    }
  }

  private removeFromReadyQueue(agentId: string): void {
    const idx = this.readyQueue.indexOf(agentId);
    if (idx >= 0) this.readyQueue.splice(idx, 1);
  }

  private pumpReadyQueue(): void {
    if (this.closed) return;
    const cfg = this.settings();
    while (this.inFlight.size < cfg.maxConcurrent && this.readyQueue.length > 0) {
      const nextId = this.readyQueue.shift();
      if (nextId === undefined) break;
      const entry = this.scheduled.get(nextId);
      if (!entry) continue;
      this.scheduled.delete(nextId);
      this.inFlight.add(nextId);
      void this.executeEntry(entry)
        .catch((err) => {
          console.error(`[auto-resume] executeEntry failed (${entry.agentId}):`, err);
        })
        .finally(() => {
          this.inFlight.delete(nextId);
          if (!this.closed && this.readyQueue.length > 0) {
            this.scheduleNextPump();
          }
        });
      // Stagger subsequent parallel launches gently when multiple agents recover together.
      if (this.readyQueue.length > 0 && this.inFlight.size < cfg.maxConcurrent && this.staggerMs > 0) {
        this.scheduleNextPump();
        break;
      }
    }
  }

  private scheduleNextPump(): void {
    if (this.staggerTimer || this.closed) return;
    const delay = Math.max(0, this.staggerMs);
    this.staggerTimer = setTimeout(() => {
      this.staggerTimer = null;
      try {
        this.pumpReadyQueue();
      } catch (err) {
        console.error("[auto-resume] staggered pump failed:", err);
      }
    }, delay);
    this.staggerTimer.unref?.();
  }

  // ── Core Execution Pipeline ──

  private async executeEntry(entry: ScheduledEntry): Promise<void> {
    if (this.closed) return;
    const agent = this.repo.agent(entry.agentId);
    if (!agent) return;

    const cfg = this.settings();
    const effectiveMode = effectiveAgentAutoResumeMode(cfg, agent.autoResume);
    if (effectiveMode === "off" || agent.archived || isNativeSubagent(agent)) {
      this.runtime.setAutoResumeState(agent.id, null);
      this.releaseDeferredParentsForChild(agent.id);
      return;
    }
    if (this.runtime.isBusyForConfig(agent.id)) {
      this.runtime.setAutoResumeState(agent.id, null);
      this.releaseDeferredParentsForChild(agent.id);
      return;
    }

    // Re-check eligibility right before executing (user may have changed state during countdown).
    const freshCheck = this.inspectAgentEligibility(agent, entry.trigger);
    if (freshCheck.kind !== "eligible") {
      if (freshCheck.kind === "skip" || freshCheck.kind === "exhausted") {
        const now = this.now();
        this.persistState(agent.id, {
          rootTurnId: freshCheck.rootTurnId,
          trigger: freshCheck.trigger,
          tier: freshCheck.tier,
          status: freshCheck.kind === "skip" ? "skipped" : "exhausted",
          attempt: freshCheck.attempt,
          maxAttempts: freshCheck.maxAttempts,
          scheduledAt: now,
          runAt: null,
          updatedAt: now,
          reason: freshCheck.reason,
          ...(freshCheck.toolNames?.length ? { toolNames: freshCheck.toolNames } : {}),
        });
        if (freshCheck.kind === "exhausted" || freshCheck.notify) {
          this.notifySkippedOrExhausted(agent, freshCheck.reason, freshCheck.kind === "exhausted");
        }
      }
      this.releaseDeferredParentsForChild(agent.id);
      return;
    }

    const now = this.now();
    const latestTurn = this.repo.latestTurn(agent.id);
    const heldRun = this.scheduler.heldRunForAgent(agent.id);

    // ── Path A1: Held interactive run with no blocking unknown/interrupted turn ──
    if (freshCheck.tier === "not_dispatched" && heldRun && (!latestTurn || latestTurn.status === "completed")) {
      const resumed = this.scheduler.resumeHeldRun(heldRun.run.id);
      this.persistState(agent.id, {
        rootTurnId: freshCheck.rootTurnId,
        trigger: freshCheck.trigger,
        tier: "not_dispatched",
        status: resumed ? "resumed" : "skipped",
        attempt: resumed ? 1 : 0,
        maxAttempts: freshCheck.maxAttempts,
        scheduledAt: now,
        runAt: null,
        updatedAt: this.now(),
        reason: resumed ? "Resumed restart-held queued task" : "authorization_revoked",
      });
      this.releaseDeferredParentsForChild(agent.id);
      return;
    }

    if (!latestTurn) return;

    // Verify schedule grant if the interrupted turn belonged to a scheduled automation.
    const originalRun = this.scheduler.runRecordForTurn(latestTurn.id);
    if (originalRun?.run.scheduleId) {
      const sched = this.scheduler.schedule(originalRun.run.scheduleId);
      if (!sched || !sched.enabled || !sched.executionAuthorized || sched.deletedAt !== null) {
        this.persistState(agent.id, {
          rootTurnId: freshCheck.rootTurnId,
          trigger: freshCheck.trigger,
          tier: freshCheck.tier,
          status: "skipped",
          attempt: freshCheck.priorAttempts,
          maxAttempts: freshCheck.maxAttempts,
          scheduledAt: now,
          runAt: null,
          updatedAt: this.now(),
          reason: "schedule_disabled",
        });
        this.releaseDeferredParentsForChild(agent.id);
        return;
      }
    }

    let resolvedTier: AutoResumeTier = freshCheck.tier;

    // ── Step 1: Non-destructive native history reconciliation when turn is `unknown` ──
    if (latestTurn.status === "unknown" || agent.state === "unknown") {
      this.persistState(agent.id, {
        rootTurnId: freshCheck.rootTurnId,
        trigger: freshCheck.trigger,
        tier: resolvedTier,
        status: "reconciling",
        attempt: freshCheck.priorAttempts,
        maxAttempts: freshCheck.maxAttempts,
        scheduledAt: now,
        runAt: null,
        updatedAt: this.now(),
        reason: null,
        ...(freshCheck.toolNames.length > 0 ? { toolNames: freshCheck.toolNames } : {}),
      });
      try {
        const check = await this.runtime.reconcileUnknown(agent.id, "check");
        if (this.closed) return;
        if (check.settledAs === "completed") {
          // Native runtime already finished the turn! No redundant resume prompt needed.
          // If a restart-held run or pending follow-up is waiting behind it, advance it cleanly.
          const waitingHeld = this.scheduler.heldRunForAgent(agent.id);
          if (waitingHeld) {
            this.scheduler.resumeHeldRun(waitingHeld.run.id);
          } else {
            const pending = pendingFollowUps(this.repo.items(agent.id));
            if (pending[0]) {
              const followCmdId = autoResumeCommandId(freshCheck.rootTurnId, freshCheck.priorAttempts + 1);
              try {
                this.scheduler.admitAutoResume(
                  { type: "agent.followUp.continue", commandId: followCmdId, agentId: agent.id, itemId: pending[0].id },
                  originalRun?.authorityId ?? null,
                );
              } catch {
                // Follow-up stays cleanly held if authorization changed
              }
            }
          }
          this.persistState(agent.id, {
            rootTurnId: freshCheck.rootTurnId,
            trigger: freshCheck.trigger,
            tier: "clean_interrupted",
            status: "resumed",
            attempt: freshCheck.priorAttempts,
            maxAttempts: freshCheck.maxAttempts,
            scheduledAt: now,
            runAt: null,
            updatedAt: this.now(),
            reason: "recovered_from_native_history",
          });
          this.releaseDeferredParentsForChild(agent.id);
          return;
        }
        if (check.settledAs === "interrupted") {
          // Native history proved a clean interruption with no open tool!
          resolvedTier = "clean_interrupted";
        } else {
          // Still unconfirmed (`unknown`).
          if (effectiveMode === "safe") {
            this.persistState(agent.id, {
              rootTurnId: freshCheck.rootTurnId,
              trigger: freshCheck.trigger,
              tier: "unknown_aggressive",
              status: "skipped",
              attempt: freshCheck.priorAttempts,
              maxAttempts: freshCheck.maxAttempts,
              scheduledAt: now,
              runAt: null,
              updatedAt: this.now(),
              reason: "unconfirmed_side_effects",
              ...(freshCheck.toolNames.length > 0 ? { toolNames: freshCheck.toolNames } : {}),
            });
            this.notifySkippedOrExhausted(agent, "unconfirmed_side_effects", false);
            this.releaseDeferredParentsForChild(agent.id);
            return;
          }
          // Aggressive mode: explicitly settle & release the unknown turn with full audit trail.
          await this.runtime.reconcileUnknown(agent.id, "settle", {
            reason: "Auto-resume (aggressive) released unconfirmed turn after disconnect",
          });
          resolvedTier = "unknown_aggressive";
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.persistState(agent.id, {
          rootTurnId: freshCheck.rootTurnId,
          trigger: freshCheck.trigger,
          tier: resolvedTier,
          status: "skipped",
          attempt: freshCheck.priorAttempts,
          maxAttempts: freshCheck.maxAttempts,
          scheduledAt: now,
          runAt: null,
          updatedAt: this.now(),
          reason: msg,
        });
        this.releaseDeferredParentsForChild(agent.id);
        return;
      }
    }

    if (this.closed) return;

    // ── Step 2: Prepare dispatch payload (Tier A replays original input; Tier B/C send guarded continuation) ──
    const nextAttempt = freshCheck.priorAttempts + 1;
    const commandId = autoResumeCommandId(freshCheck.rootTurnId, nextAttempt);
    let text: string;
    let mentions: Mention[] = [];
    let attachments: AttachmentRef[] | undefined;

    if (resolvedTier === "not_dispatched") {
      const turnItems = this.repo.itemsForTurns(agent.id, [latestTurn.id], false);
      const userMsg = turnItems.find((i) => i.kind === "user_message");
      if (userMsg) {
        text = userMsg.text;
        mentions = userMsg.mentions;
        attachments = userMsg.attachments;
      } else {
        text = buildAutoResumePrompt({ tier: "clean_interrupted", trigger: freshCheck.trigger });
      }
    } else {
      text = buildAutoResumePrompt({
        tier: resolvedTier === "unknown_aggressive" ? "unknown_aggressive" : "clean_interrupted",
        trigger: freshCheck.trigger,
        toolNames: freshCheck.toolNames,
      });
    }

    this.persistState(agent.id, {
      rootTurnId: freshCheck.rootTurnId,
      trigger: freshCheck.trigger,
      tier: resolvedTier,
      status: "resuming",
      attempt: nextAttempt,
      maxAttempts: freshCheck.maxAttempts,
      scheduledAt: now,
      runAt: null,
      updatedAt: this.now(),
      reason: null,
      ...(freshCheck.toolNames.length > 0 ? { toolNames: freshCheck.toolNames } : {}),
    });

    try {
      const admitted = this.scheduler.admitAutoResume(
        {
          type: "agent.send",
          commandId,
          agentId: agent.id,
          text,
          mentions,
          ...(attachments?.length ? { attachments } : {}),
          mode: "queue",
        },
        originalRun?.authorityId ?? null,
        {
          origin: "auto_resume",
          autoResumeOfTurnId: freshCheck.rootTurnId,
          autoResumeAttempt: nextAttempt,
        },
      );
      this.persistState(agent.id, {
        rootTurnId: freshCheck.rootTurnId,
        trigger: freshCheck.trigger,
        tier: resolvedTier,
        status: "resumed",
        attempt: nextAttempt,
        maxAttempts: freshCheck.maxAttempts,
        scheduledAt: now,
        runAt: null,
        updatedAt: this.now(),
        reason: admitted.admitted ? null : "already_admitted",
        ...(freshCheck.toolNames.length > 0 ? { toolNames: freshCheck.toolNames } : {}),
      });
      // Release deferred parent coordinators once the child assignment is back in `running` state!
      this.releaseDeferredParentsForChild(agent.id);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.persistState(agent.id, {
        rootTurnId: freshCheck.rootTurnId,
        trigger: freshCheck.trigger,
        tier: resolvedTier,
        status: "skipped",
        attempt: freshCheck.priorAttempts,
        maxAttempts: freshCheck.maxAttempts,
        scheduledAt: now,
        runAt: null,
        updatedAt: this.now(),
        reason: msg,
        ...(freshCheck.toolNames.length > 0 ? { toolNames: freshCheck.toolNames } : {}),
      });
      this.notifySkippedOrExhausted(agent, msg, false);
      this.releaseDeferredParentsForChild(agent.id);
    }
  }

  private handleAutoResumeTurnFailed(agentId: string, turn: Turn, cfg: AutoResumeSettings): void {
    const agent = this.repo.agent(agentId);
    if (!agent || agent.archived) return;
    const rootTurnId = turn.autoResumeOfTurnId ?? turn.id;
    const attempt = turn.autoResumeAttempt ?? 1;
    const turnItems = this.repo.itemsForTurns(agentId, [turn.id], false);
    const errItem = [...turnItems].reverse().find((i) => i.kind === "error");
    const errCode = errItem?.code ?? "start_failed";
    const now = this.now();

    // Optional carried-context fallback when native session expired.
    if (errCode === "session_expired" && cfg.allowExpiredContextCarry && attempt < cfg.maxAttempts) {
      if (this.runtime.prepareExpiredSessionCarry(agentId)) {
        this.evaluateAndScheduleAgent(agentId, "host_restart", { useBackoff: true, backoffIndex: 0 });
        return;
      }
    }

    // Permanent errors must not retry in a tight loop.
    if (
      errCode === "auth_required" ||
      errCode === "billing_required" ||
      errCode === "session_expired" ||
      errCode === "context_overflow" ||
      errCode === "model_unavailable" ||
      errCode === "content_filtered" ||
      errCode === "invalid_request" ||
      errCode === "unsupported" ||
      errCode === "library_configuration"
    ) {
      this.persistState(agentId, {
        rootTurnId,
        trigger: agent.autoResumeState?.trigger ?? "transport_lost",
        tier: agent.autoResumeState?.tier ?? "clean_interrupted",
        status: "skipped",
        attempt,
        maxAttempts: cfg.maxAttempts,
        scheduledAt: now,
        runAt: null,
        updatedAt: now,
        reason: errCode,
      });
      this.notifySkippedOrExhausted(agent, errCode, false);
      return;
    }

    // Transient transport/startup/network failure: retry with backoff while under attempt budget.
    if (
      cfg.onLiveDisconnect &&
      attempt < cfg.maxAttempts &&
      (errCode === "transport_lost" ||
        errCode === "start_failed" ||
        errCode === "network_error" ||
        errCode === "overloaded")
    ) {
      const nextBackoffIdx = Math.min(attempt, this.liveBackoffMs.length - 1);
      const delay = this.liveBackoffMs[nextBackoffIdx] ?? cfg.graceDelayMs;
      const runAt = now + delay;
      const entry: ScheduledEntry = {
        agentId,
        rootTurnId,
        trigger: "transport_lost",
        tier: agent.autoResumeState?.tier ?? "clean_interrupted",
        toolNames: agent.autoResumeState?.toolNames ?? [],
        attempt,
        maxAttempts: cfg.maxAttempts,
        backoffIndex: nextBackoffIdx,
        runAt,
        timer: null,
      };
      this.scheduled.set(agentId, entry);
      this.persistState(agentId, {
        rootTurnId,
        trigger: entry.trigger,
        tier: entry.tier,
        status: "scheduled",
        attempt,
        maxAttempts: cfg.maxAttempts,
        scheduledAt: now,
        runAt,
        updatedAt: now,
        reason: `retry_after_${errCode}`,
        ...(entry.toolNames.length > 0 ? { toolNames: entry.toolNames } : {}),
      });
      this.armEntryTimer(entry);
      return;
    }

    this.persistState(agentId, {
      rootTurnId,
      trigger: agent.autoResumeState?.trigger ?? "transport_lost",
      tier: agent.autoResumeState?.tier ?? "clean_interrupted",
      status: "exhausted",
      attempt,
      maxAttempts: cfg.maxAttempts,
      scheduledAt: now,
      runAt: null,
      updatedAt: now,
      reason: errItem?.message ?? turn.message ?? errCode,
    });
    this.notifySkippedOrExhausted(agent, errCode, true);
  }

  // ── Helpers ──

  private startClockDriftMonitor(): void {
    if (this.clockDriftTimer || this.clockDriftCheckMs <= 0 || this.closed) return;
    this.lastClockTickAt = this.now();
    this.clockDriftTimer = setInterval(() => {
      if (this.closed) return;
      const current = this.now();
      const elapsed = current - this.lastClockTickAt;
      this.lastClockTickAt = current;
      if (elapsed - this.clockDriftCheckMs > this.clockDriftThresholdMs) {
        try {
          this.onPowerResume("clock_drift");
        } catch (err) {
          console.error("[auto-resume] power resume handler failed:", err);
        }
      }
    }, this.clockDriftCheckMs);
    this.clockDriftTimer.unref?.();
  }

  private persistState(agentId: string, state: AutoResumeState): void {
    try {
      this.runtime.setAutoResumeState(agentId, state);
    } catch {
      // ignore if db is closing
    }
  }

  private notifySkippedOrExhausted(agent: Agent, reason: string, exhausted: boolean): void {
    try {
      this.notifications.record({
        kind: exhausted ? "agent.failed" : "agent.approval",
        priority: exhausted ? "urgent" : "normal",
        title: agent.title || "Ramulus",
        body: exhausted ? `Auto-resume stopped (${reason})` : `Auto-resume paused (${reason})`,
        workspaceId: agent.workspaceId,
        agentId: agent.id,
        deepLink: `ramulus://agent/${encodeURIComponent(this.hostId)}/${encodeURIComponent(agent.id)}`,
        groupKey: `auto-resume:${agent.id}:${exhausted ? "exhausted" : "skipped"}`,
      });
    } catch {
      // non-fatal notification recording error
    }
  }
}
