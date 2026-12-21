import {
  type CommandOf,
  canonicalScheduleTimeZone,
  nextOccurrence,
  permissionModeAvailable,
  previousOccurrence,
  type Schedule,
  type ScheduleCadence,
  type ScheduleForecast,
  type ScheduleForecastInput,
  type ScheduleSpec,
  scheduleLocalTimestamp,
  type Turn,
  titleFromText,
  upcomingOccurrences,
  type WorkRun,
} from "@ramulus/core";
import { AttachmentError } from "../../storage/attachments.ts";
import { newId } from "../../util/ids.ts";
import type { AgentPrincipal } from "../agents/access.ts";
import { type DispatchContext, dispatchWork, prepareWork } from "../agents/dispatch.ts";
import { RuntimeError, type TurnStartMeta } from "../agents/runtime.ts";
import { CommandError } from "../command-error.ts";
import {
  ACTIVE_RUN_STATES,
  type DispatchCommand,
  type DispatchWork,
  type RunRecord,
  type ScheduleRecord,
  type SchedulingStore,
  type TurnScheduling,
} from "./ports.ts";

type PlanCommand = CommandOf<
  | "schedule.create"
  | "schedule.update"
  | "schedule.enable"
  | "schedule.setExecution"
  | "schedule.remove"
  | "schedule.run"
>;
type RunCommand = CommandOf<"workRun.cancel" | "workRun.resume" | "workRun.release">;

export type CompanionTriggerFireHandler = (
  companionId: string,
  triggerId: string,
  scheduledAt: number,
) => Promise<void> | void;

export interface SchedulerOptions {
  now?: () => number;
  canDispatch?: (authorityId: string, workspaceId: string, capability: "operate", pairedDispatch?: boolean) => boolean;
  canDispatchCompanion?: (authorityId: string, companionId: string) => boolean;
  onCompanionTriggerFire?: CompanionTriggerFireHandler;
  /** Lateness at which a due occurrence becomes a missed occurrence. */
  lateAfterMs?: number;
  catchupWithinMs?: number;
}

const minute = 60_000;
const MAX_SLEEP_MS = 60_000;
const isActiveRun = (run: WorkRun) => ACTIVE_RUN_STATES.some((status) => run.status === status);
const isQueued = (run: WorkRun) => run.status === "queued" || run.status === "held";

export class Scheduler implements TurnScheduling {
  private readonly store: SchedulingStore;
  private readonly ctx: DispatchContext;
  private readonly options: SchedulerOptions;
  private readonly now: () => number;
  private readonly lateAfterMs: number;
  private readonly catchupWithinMs: number;
  private running = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private unsubscribeRepo: (() => void) | null = null;
  private wakePending = false;
  private ticking = false;
  private closed = false;
  private companionTriggerFireHandler: CompanionTriggerFireHandler | null;

  constructor(store: SchedulingStore, ctx: DispatchContext, options: SchedulerOptions = {}) {
    this.store = store;
    this.ctx = ctx;
    this.options = options;
    this.companionTriggerFireHandler = options.onCompanionTriggerFire ?? null;
    this.now = options.now ?? Date.now;
    this.lateAfterMs = options.lateAfterMs ?? minute;
    this.catchupWithinMs = options.catchupWithinMs ?? 24 * 60 * minute;
  }

  attachCompanionTriggerHook(handler: CompanionTriggerFireHandler | null): void {
    this.companionTriggerFireHandler = handler;
  }

  upsertCompanionTriggerSchedule(input: {
    scheduleId?: string | null;
    companionId: string;
    triggerId: string;
    title: string;
    cadence: ScheduleCadence;
    timeZone: string;
    missedPolicy: "skip" | "catchup";
    enabled: boolean;
  }): Schedule {
    this.requireOpen();
    const zone = canonicalScheduleTimeZone(input.timeZone);
    const now = this.now();
    const existing = input.scheduleId ? this.store.schedule(input.scheduleId) : null;
    const nextAt = input.enabled ? nextOccurrence(input.cadence, zone, now) : null;
    const schedule: Schedule = existing
      ? {
          ...existing.schedule,
          title: input.title,
          cadence: input.cadence,
          timeZone: zone,
          missedPolicy: input.missedPolicy,
          target: { kind: "companion_trigger", companionId: input.companionId, triggerId: input.triggerId },
          companionId: input.companionId,
          triggerId: input.triggerId,
          workspaceId: null,
          revision: existing.schedule.revision + 1,
          enabled: input.enabled,
          executionAuthorized: input.enabled,
          deletedAt: null,
          nextAt,
          updatedAt: now,
        }
      : {
          id: newId("s"),
          workspaceId: null,
          companionId: input.companionId,
          triggerId: input.triggerId,
          title: input.title,
          cadence: input.cadence,
          timeZone: zone,
          missedPolicy: input.missedPolicy,
          target: { kind: "companion_trigger", companionId: input.companionId, triggerId: input.triggerId },
          revision: 1,
          enabled: input.enabled,
          executionAuthorized: input.enabled,
          calendarVersion: 1,
          nextAt,
          createdAt: now,
          updatedAt: now,
          deletedAt: null,
        };
    this.store.write(() => {
      this.store.saveSchedule({
        schedule,
        executionGrantId: input.enabled ? (existing?.executionGrantId ?? newId("sg")) : null,
        processedThroughAt: existing?.processedThroughAt ?? null,
      });
      this.store.afterCommit(() => this.wake());
    });
    return schedule;
  }

  removeCompanionTriggerSchedule(scheduleId: string): void {
    const existing = this.store.schedule(scheduleId);
    if (!existing || existing.schedule.deletedAt !== null) return;
    const now = this.now();
    this.store.write(() => {
      this.store.saveSchedule({
        ...existing,
        executionGrantId: null,
        schedule: {
          ...existing.schedule,
          enabled: false,
          executionAuthorized: false,
          nextAt: null,
          deletedAt: now,
          revision: existing.schedule.revision + 1,
          updatedAt: now,
        },
      });
      for (const run of this.store.liveRuns()) {
        if (run.run.scheduleId === scheduleId && isQueued(run.run)) {
          this.terminal(run, "cancelled", "Companion trigger removed");
        }
      }
      this.store.afterCommit(() => this.wake());
    });
  }

  removeCompanionSchedulesForCompanion(companionId: string): void {
    for (const s of this.store.schedules()) {
      if (
        s.companionId === companionId ||
        (s.target.kind === "companion_trigger" && s.target.companionId === companionId)
      ) {
        this.removeCompanionTriggerSchedule(s.id);
      }
    }
  }

  schedules(): Schedule[] {
    return this.store.schedules();
  }

  forecast({ cadence, timeZone }: ScheduleForecastInput): ScheduleForecast {
    const zone = canonicalScheduleTimeZone(timeZone);
    const computedAt = this.now();
    return { computedAt, timeZone: zone, upcoming: upcomingOccurrences(cadence, zone, computedAt) };
  }

  schedule(id: string): Schedule | null {
    return this.store.schedule(id)?.schedule ?? null;
  }

  getRun(id: string): WorkRun | null {
    return this.store.run(id)?.run ?? null;
  }

  recentRuns(): WorkRun[] {
    return this.store.recentRuns();
  }

  liveRuns(): WorkRun[] {
    return this.store.liveRuns().map((record) => record.run);
  }

  runRecordForTurn(turnId: string): RunRecord | null {
    return this.store.runForTurn(turnId);
  }

  heldRunForAgent(agentId: string): RunRecord | null {
    return (
      this.store.liveRuns().find((record) => record.run.agentId === agentId && record.run.status === "held") ?? null
    );
  }

  /** Resumes a restart-held interactive run after re-checking its original execution authority. */
  resumeHeldRun(runId: string): boolean {
    if (this.closed) return false;
    return this.store.write(() => {
      const record = this.store.run(runId);
      if (!record || record.run.status !== "held") return false;
      if (!this.canRun(record)) return false;
      this.change({ ...record, expiresAt: null }, { status: "queued", reason: null });
      this.store.afterCommit(() => this.wake());
      return true;
    });
  }

  /**
   * Idempotently admits an automatic resume turn through the standard scheduling & receipt boundary.
   * Re-checks execution authority and single-flight run locks in the same SQLite transaction.
   */
  admitAutoResume(
    command: CommandOf<"agent.send" | "agent.followUp.continue">,
    authorityId: string | null,
    turnMeta?: TurnStartMeta,
  ): { admitted: boolean; result: Record<string, string> } {
    this.requireOpen();
    return this.store.write(() => {
      const existing = this.ctx.repo.receipt(command.commandId);
      if (existing) {
        return { admitted: false, result: existing.result ?? {} };
      }
      const work = prepareWork(this.ctx, command);
      if (
        !this.authorized(authorityId, work.workspaceId, null, command) ||
        (command.type === "agent.followUp.continue" &&
          !this.authorized(this.store.followUpAuthority(command.itemId), work.workspaceId))
      ) {
        throw new CommandError("forbidden", "Execution grant for this task was revoked");
      }
      const live = this.store.liveRuns();
      if (work.agentId && live.some((entry) => entry.run.agentId === work.agentId)) {
        throw new CommandError("run_conflict", "This Agent already has a queued, running, or unreconciled task");
      }
      const now = this.now();
      const record = this.newRun(work, authorityId, null, null, command.commandId, now);
      const result = this.claim(record, null, turnMeta);
      this.ctx.repo.saveReceipt({
        commandId: command.commandId,
        status: "accepted",
        result,
        error: null,
        at: now,
      });
      return { admitted: true, result };
    });
  }

  /** Cancels any queued or held runs targeting one of the given Agents (inside a Repo.write). */
  cancelQueuedForAgents(agentIds: ReadonlySet<string>, reason: string): number {
    if (agentIds.size === 0) return 0;
    let count = 0;
    for (const record of this.store.liveRuns()) {
      const { run } = record;
      if (!run.agentId || !agentIds.has(run.agentId)) continue;
      if (!isQueued(run)) continue;
      this.terminal(record, "cancelled", reason);
      count += 1;
    }
    if (count > 0) this.store.afterCommit(() => this.wake());
    return count;
  }

  /** Releases any unreleased unknown runs targeting one of the given Agents (inside a Repo.write). */
  releaseUnknownForAgents(agentIds: ReadonlySet<string>): number {
    if (agentIds.size === 0) return 0;
    let count = 0;
    const now = this.now();
    for (const record of this.store.liveRuns()) {
      const { run } = record;
      if (!run.agentId || !agentIds.has(run.agentId)) continue;
      if (run.status !== "unknown" || run.releasedAt !== null) continue;
      this.change(record, { releasedAt: now, reason: run.reason });
      count += 1;
    }
    if (count > 0) this.store.afterCommit(() => this.wake());
    return count;
  }

  /** Cancels any queued or held runs targeting one of the given Workspaces (inside a Repo.write). */
  cancelQueuedForWorkspaces(workspaceIds: ReadonlySet<string>, reason: string): number {
    if (workspaceIds.size === 0) return 0;
    let count = 0;
    for (const record of this.store.liveRuns()) {
      const { run } = record;
      if (!run.workspaceId || !workspaceIds.has(run.workspaceId)) continue;
      if (!isQueued(run)) continue;
      this.terminal(record, "cancelled", reason);
      count += 1;
    }
    if (count > 0) this.store.afterCommit(() => this.wake());
    return count;
  }

  start(): void {
    if (this.running || this.closed) return;
    this.running = true;
    this.store.write(() => {
      const now = this.now();
      for (const record of this.store.liveRuns()) {
        if (record.run.status === "queued" && record.run.trigger === "interactive") {
          this.change(record, { status: "held", reason: "Awaiting confirmation after Host restart" });
        } else if (
          record.run.status === "unknown" &&
          record.run.releasedAt === null &&
          record.run.agentId &&
          (this.ctx.repo.agent(record.run.agentId)?.archived ?? true)
        ) {
          this.change(record, { releasedAt: now, reason: record.run.reason });
        }
      }
    });
    this.unsubscribeRepo = this.ctx.repo.subscribe((event) => {
      if (this.closed || this.ticking) return;
      if (
        event.type === "schedule.upserted" ||
        event.type === "run.upserted" ||
        event.type === "workspace.deleted" ||
        event.type === "project.deleted"
      ) {
        this.wake();
      }
    });
    this.wake();
  }

  close(): void {
    this.closed = true;
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.unsubscribeRepo?.();
    this.unsubscribeRepo = null;
  }

  private scheduleNextTick(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (!this.running || this.closed) return;
    let earliest = Infinity;
    for (const schedule of this.store.schedules()) {
      if (schedule.nextAt !== null && schedule.nextAt < earliest) {
        earliest = schedule.nextAt;
      }
    }
    if (!Number.isFinite(earliest)) return;
    const delay = Math.min(Math.max(1, earliest - this.now()), MAX_SLEEP_MS);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.wake();
    }, delay);
    this.timer.unref();
  }

  private wake(): void {
    if (!this.running || this.closed || this.wakePending) return;
    this.wakePending = true;
    queueMicrotask(() => {
      this.wakePending = false;
      if (this.closed) return;
      try {
        this.tick();
      } catch (error) {
        console.error("[scheduler] poll failed:", error);
      }
    });
  }

  tick(): void {
    if (this.closed) return;
    this.ticking = true;
    try {
      const now = this.now();
      const due = this.store.dueSchedules(now);
      for (const record of due) {
        try {
          this.store.write(() => {
            this.advanceCalendar(record, now);
          });
        } catch (error) {
          console.error(`[scheduler] failed to advance schedule ${record.schedule.id}:`, error);
        }
      }
      // Each claim commits before the next claim checks slots and the live runtime.
      let claims = 0;
      while (claims < 500 && this.store.write(() => this.claimOne())) {
        claims += 1;
      }
    } finally {
      this.ticking = false;
      if (this.running && !this.closed) {
        try {
          this.scheduleNextTick();
        } catch (error) {
          console.error("[scheduler] failed to arm next tick:", error);
        }
      }
    }
  }

  private requireOpen(): void {
    if (this.closed) throw new CommandError("host_closing", "Host is shutting down");
  }

  private authorized(
    authorityId: string | null,
    workspaceId: string | null,
    companionId: string | null = null,
    command?: DispatchCommand,
  ): boolean {
    if (authorityId === null) return true;
    if (workspaceId === null) {
      return (
        companionId !== null &&
        (this.options.canDispatchCompanion ? this.options.canDispatchCompanion(authorityId, companionId) : true)
      );
    }
    const pairedDispatch = command?.type === "agent.create" && command.pairedDispatch === true;
    return this.options.canDispatch?.(authorityId, workspaceId, "operate", pairedDispatch) === true;
  }

  private plan(id: string, revision: number): ScheduleRecord {
    const record = this.store.schedule(id);
    if (!record || record.schedule.deletedAt !== null)
      throw new CommandError("not_found", "Scheduled automation not found");
    if (record.schedule.revision !== revision)
      throw new CommandError("revision_conflict", "This automation was updated elsewhere");
    return record;
  }

  private validateSpec(workspaceId: string | null, spec: ScheduleSpec): ScheduleSpec {
    if (spec.target.kind === "companion_trigger") {
      const companion = this.ctx.repo.companion(spec.target.companionId);
      if (!companion || companion.status === "archived") {
        throw new CommandError("invalid_schedule_target", "Companion must exist and not be archived");
      }
    } else {
      if (!workspaceId) throw new CommandError("not_found", "Available workspace not found");
      const workspace = this.ctx.repo.workspace(workspaceId);
      if (!workspace || workspace.archived) throw new CommandError("not_found", "Available workspace not found");
      if (spec.target.kind === "agent") {
        const agent = this.ctx.repo.agent(spec.target.agentId);
        if (!agent || agent.archived || agent.workspaceId !== workspaceId)
          throw new CommandError("invalid_schedule_target", "Agent must belong to this workspace and not be archived");
      } else {
        const { executor, permissionMode } = spec.target;
        const caps =
          this.ctx.executors.info(executor)?.capabilities ?? this.ctx.executors.adapter(executor)?.capabilities();
        if (!caps) throw new CommandError("invalid_schedule_target", "Executor not found");
        if (!permissionModeAvailable(caps, permissionMode)) {
          throw new CommandError(
            "invalid_schedule_target",
            `${executor} does not support permission mode ${permissionMode}`,
          );
        }
      }
    }
    try {
      return { ...spec, timeZone: canonicalScheduleTimeZone(spec.timeZone) };
    } catch {
      throw new CommandError("invalid_timezone", "Time zone must be a valid IANA time zone");
    }
  }

  changePlan(command: PlanCommand, authorityId: string | null): Record<string, string> {
    this.requireOpen();
    const now = this.now();
    if (command.type === "schedule.create") {
      const spec = this.validateSpec(command.workspaceId, command.spec);
      const companionId = spec.target.kind === "companion_trigger" ? spec.target.companionId : null;
      const triggerId = spec.target.kind === "companion_trigger" ? spec.target.triggerId : null;
      const schedule: Schedule = {
        ...spec,
        id: newId("s"),
        workspaceId: spec.target.kind === "companion_trigger" ? null : command.workspaceId,
        companionId,
        triggerId,
        revision: 1,
        enabled: command.enabled,
        executionAuthorized: command.enabled,
        calendarVersion: 1,
        nextAt: command.enabled ? nextOccurrence(spec.cadence, spec.timeZone, now) : null,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      };
      this.store.saveSchedule({
        schedule,
        executionGrantId: command.enabled ? newId("sg") : null,
        processedThroughAt: null,
      });
      this.store.afterCommit(() => this.wake());
      return { scheduleId: schedule.id };
    }
    const record = this.plan(command.scheduleId, command.revision);
    const schedule = record.schedule;
    if (command.type === "schedule.run") {
      if (!schedule.enabled || !record.executionGrantId) {
        throw new CommandError(
          "schedule_disabled",
          "Enable the scheduled automation and grant execution permission first",
        );
      }
      if (!this.authorized(authorityId, schedule.workspaceId, schedule.companionId ?? null))
        throw new CommandError("forbidden", "No permission to run tasks in this workspace");
      const run = this.enqueueSchedule(record, null, command.commandId, authorityId, now);
      this.store.afterCommit(() => this.wake());
      return {
        scheduleId: schedule.id,
        runId: run.id,
        ...(run.agentId ? { agentId: run.agentId } : {}),
        ...(run.turnId ? { turnId: run.turnId } : {}),
      };
    }
    const spec = command.type === "schedule.update" ? this.validateSpec(schedule.workspaceId, command.spec) : null;
    const enabled =
      command.type === "schedule.enable"
        ? command.enabled
        : command.type === "schedule.remove"
          ? false
          : schedule.enabled;
    const deletedAt = command.type === "schedule.remove" ? now : null;
    const executionGrantId =
      command.type === "schedule.setExecution"
        ? command.allowed
          ? (record.executionGrantId ?? newId("sg"))
          : null
        : command.type === "schedule.remove"
          ? null
          : record.executionGrantId;
    const authorized = executionGrantId !== null;
    if (command.type === "schedule.enable" && enabled) {
      if (!authorized) {
        throw new CommandError("schedule_disabled", "Grant execution permission for the scheduled automation first");
      }
      this.validateSpec(schedule.workspaceId, schedule);
    }
    const next = {
      ...schedule,
      ...spec,
      enabled,
      deletedAt,
      executionAuthorized: authorized,
      revision: schedule.revision + 1,
      updatedAt: now,
      nextAt: null as number | null,
    };
    if (enabled && authorized) {
      next.nextAt = nextOccurrence(next.cadence, next.timeZone, Math.max(now, record.processedThroughAt ?? now));
    }
    this.store.saveSchedule({ ...record, schedule: next, executionGrantId });
    if (!enabled || !authorized || spec) {
      for (const run of this.store.liveRuns()) {
        if (run.run.scheduleId === schedule.id && isQueued(run.run)) {
          this.terminal(run, "cancelled", "Scheduled automation changed or its execution grant was revoked");
        }
      }
    }
    this.store.afterCommit(() => this.wake());
    return { scheduleId: schedule.id };
  }

  admitInteractive(
    command: DispatchCommand,
    authorityId: string | null,
    callerPrincipal: AgentPrincipal | null = null,
    turnMeta?: TurnStartMeta,
  ): Record<string, string> {
    this.requireOpen();
    const work = prepareWork(this.ctx, command);
    if (
      !this.authorized(authorityId, work.workspaceId, null, command) ||
      (command.type === "agent.followUp.continue" &&
        !this.authorized(this.store.followUpAuthority(command.itemId), work.workspaceId))
    ) {
      throw new CommandError("forbidden", "Execution grant for this task was revoked");
    }
    const live = this.store.liveRuns();
    if (work.agentId && live.some((entry) => entry.run.agentId === work.agentId)) {
      throw new CommandError("run_conflict", "This Agent already has a queued, running, or unreconciled task");
    }
    const record = this.newRun(work, authorityId, null, null, command.commandId, this.now());
    return this.claim(record, callerPrincipal, turnMeta, true);
  }

  rememberFollowUp(itemId: string, authorityId: string | null): void {
    this.store.setFollowUpAuthority(itemId, authorityId);
  }

  forgetFollowUp(itemId: string): void {
    this.store.deleteFollowUpAuthority(itemId);
  }

  canContinueFollowUp(itemId: string, workspaceId: string): boolean {
    const authorityId = this.store.followUpAuthority(itemId);
    return !this.closed && this.authorized(authorityId, workspaceId);
  }

  assertContinueFollowUpAuthorized(
    command: CommandOf<"agent.followUp.continue">,
    workspaceId: string,
    authorityId: string | null,
  ): void {
    this.requireOpen();
    if (
      !this.authorized(authorityId, workspaceId, null, command) ||
      !this.authorized(this.store.followUpAuthority(command.itemId), workspaceId)
    ) {
      throw new CommandError("forbidden", "Execution grant for this task was revoked");
    }
    const live = this.store.liveRuns();
    if (live.some((entry) => entry.run.agentId === command.agentId)) {
      throw new CommandError("run_conflict", "This Agent already has a queued, running, or unreconciled task");
    }
  }

  continueAfterTurn(agentId: string, itemId: string, workspaceId: string, executor: string): void {
    const authorityId = this.store.followUpAuthority(itemId);
    if (this.closed || !this.authorized(authorityId, workspaceId)) return;
    const command = { type: "agent.followUp.continue", agentId, itemId, commandId: newId("auto-follow") } as const;
    const work = { command, agentId, workspaceId, executor };
    this.store.saveRun(this.newRun(work, authorityId, null, null, command.commandId, this.now()));
    this.store.afterCommit(() => this.wake());
  }

  changeRun(command: RunCommand, authorityId: string | null): Record<string, string> | (() => Promise<void>) {
    this.requireOpen();
    const record = this.store.run(command.runId);
    if (!record) throw new CommandError("not_found", "Run not found");
    const run = record.run;
    if (run.revision !== command.revision) throw new CommandError("revision_conflict", "Run status has changed");
    if (command.type === "workRun.release" && run.status === "unknown" && run.releasedAt === null) {
      this.change(record, { releasedAt: this.now(), reason: run.reason });
    } else if (command.type === "workRun.resume" && run.status === "held") {
      if (authorityId !== null && authorityId !== record.authorityId) {
        throw new CommandError("forbidden", "Only the submitting device or local operator can continue this run");
      }
      if (!this.authorized(record.authorityId, run.workspaceId, run.companionId ?? null, record.work?.command)) {
        throw new CommandError("forbidden", "Execution grant for the original task was revoked");
      }
      this.change({ ...record, expiresAt: null }, { status: "queued", reason: null });
    } else if (command.type === "workRun.cancel" && isQueued(run)) {
      this.terminal(record, "cancelled", "Cancelled before execution");
    } else if (command.type === "workRun.cancel" && isActiveRun(run) && run.agentId && run.turnId) {
      const { agentId, turnId } = run;
      this.change(record, { status: "stopping" });
      return () => this.ctx.runtime.stop(agentId, turnId);
    } else {
      throw new CommandError("run_conflict", "Operation is not allowed in the current state");
    }
    this.store.afterCommit(() => this.wake());
    return { runId: run.id };
  }

  dispatching(turnId: string): void {
    const record = this.store.runForTurn(turnId);
    if (record?.run.status !== "starting") return;
    if (!this.canRun(record)) throw new RuntimeError("forbidden", "Execution grant for this task was revoked");
    if (record.run.dispatchAt === null) this.change(record, { dispatchAt: this.now() });
  }

  verifyDispatchAllowed(turnId: string): void {
    const record = this.store.runForTurn(turnId);
    if (record?.run.status !== "starting") return;
    if (!this.canRun(record)) throw new RuntimeError("forbidden", "Execution grant for this task was revoked");
  }

  started(turnId: string): void {
    const record = this.store.runForTurn(turnId);
    if (record?.run.status === "starting") this.change(record, { status: "running", startedAt: this.now() });
  }

  finish(turn: Turn): void {
    const record = this.store.runForTurn(turn.id);
    if (!record || !isActiveRun(record.run) || turn.status === "running") return;
    if (record.work?.command.type === "agent.followUp.continue") {
      this.forgetFollowUp(record.work.command.itemId);
    }
    this.change(
      { ...record, work: null, expiresAt: null },
      {
        status: turn.status,
        endedAt: turn.endedAt ?? this.now(),
        reason: turn.message,
      },
    );
    this.store.afterCommit(() => this.wake());
  }

  recoveryStatus(turn: Turn): Turn["status"] {
    const record = this.store.runForTurn(turn.id);
    return record && record.run.dispatchAt === null ? "interrupted" : "unknown";
  }

  reconcileUnknownTurn(turnId: string, status: "completed" | "interrupted", reason: string): string | null {
    const record = this.store.runForTurn(turnId);
    if (!record || record.run.status !== "unknown") return null;
    const now = this.now();
    this.change(
      { ...record, work: null, expiresAt: null },
      { status, endedAt: record.run.endedAt ?? now, releasedAt: record.run.releasedAt ?? now, reason },
    );
    this.store.afterCommit(() => this.wake());
    return record.run.id;
  }

  private change(record: RunRecord, patch: Partial<WorkRun>): RunRecord {
    const next = { ...record, run: { ...record.run, ...patch, revision: record.run.revision + 1 } };
    this.store.saveRun(next);
    return next;
  }

  private terminal(record: RunRecord, status: "cancelled" | "rejected" | "skipped", reason: string): WorkRun {
    return this.change({ ...record, work: null, expiresAt: null }, { status, reason, endedAt: this.now() }).run;
  }

  private newRun(
    work: DispatchWork | null,
    authorityId: string | null,
    schedule: ScheduleRecord | null,
    scheduledAt: number | null,
    commandId: string | null,
    now: number,
  ): RunRecord {
    const command = work?.command;
    const workspaceId = schedule ? schedule.schedule.workspaceId : (work?.workspaceId ?? null);
    const companionId =
      schedule?.schedule.companionId ??
      (schedule?.schedule.target.kind === "companion_trigger" ? schedule.schedule.target.companionId : null);
    const triggerId =
      schedule?.schedule.triggerId ??
      (schedule?.schedule.target.kind === "companion_trigger" ? schedule.schedule.target.triggerId : null);
    if (!workspaceId && !companionId) throw new Error("Cannot record work without a Workspace or Companion");
    const title =
      schedule?.schedule.title ?? (command && "text" in command ? titleFromText(command.text) : "Follow-up");
    const timeZone = schedule?.schedule.timeZone ?? null;
    const local = scheduledAt !== null && timeZone ? scheduleLocalTimestamp(scheduledAt, timeZone) : null;
    return {
      work,
      authorityId,
      executionGrantId: schedule?.executionGrantId ?? null,
      expiresAt: null,
      run: {
        id: newId("r"),
        workspaceId,
        ...(companionId ? { companionId } : {}),
        ...(triggerId ? { triggerId } : {}),
        scheduleId: schedule?.schedule.id ?? null,
        scheduleRevision: schedule?.schedule.revision ?? null,
        trigger: scheduledAt !== null ? "automatic" : schedule ? "manual" : "interactive",
        commandId,
        agentId: work?.agentId ?? null,
        turnId: null,
        revision: 1,
        status: "queued",
        createdAt: now,
        scheduledAt,
        timeZone,
        scheduledLocalTime: local?.scheduledLocalTime ?? null,
        utcOffsetMinutes: local?.utcOffsetMinutes ?? null,
        missedThroughAt: null,
        admittedAt: null,
        dispatchAt: null,
        startedAt: null,
        endedAt: null,
        releasedAt: null,
        reason: null,
        title,
      },
    };
  }

  private enqueueSchedule(
    schedule: ScheduleRecord,
    at: number | null,
    id: string | null,
    authorityId: string | null,
    now: number,
  ): WorkRun {
    const { target, workspaceId } = schedule.schedule;
    const commandId = id ?? newId("scheduled");
    if (target.kind === "companion_trigger") {
      const record = this.newRun(null, authorityId, schedule, at, commandId, now);
      const fireAt = at ?? now;
      const runRecord: RunRecord = {
        ...record,
        expiresAt: null,
        run: {
          ...record.run,
          status: "completed",
          admittedAt: now,
          dispatchAt: now,
          startedAt: now,
          endedAt: now,
          reason: null,
        },
      };
      this.store.saveRun(runRecord);
      const hook = this.companionTriggerFireHandler;
      if (hook) {
        this.store.afterCommit(() => {
          void Promise.resolve(hook(target.companionId, target.triggerId, fireAt)).catch((err) => {
            console.error("[scheduler] companion trigger hook failed:", err);
          });
        });
      }
      return runRecord.run;
    }
    if (!workspaceId) {
      const record = this.newRun(null, authorityId, schedule, at, commandId, now);
      return this.terminal(record, "rejected", "Schedule is missing workspaceId");
    }
    const command: DispatchCommand =
      target.kind === "agent"
        ? { type: "agent.send", commandId, agentId: target.agentId, text: target.text, mentions: [], mode: "queue" }
        : {
            type: "agent.create",
            commandId,
            workspaceId,
            executor: target.executor,
            model: target.model,
            effort: target.effort,
            ...(target.serviceTier ? { serviceTier: target.serviceTier } : {}),
            permissionMode: target.permissionMode,
            text: target.text,
            mentions: [],
            parentId: null,
          };
    const record = this.newRun(null, authorityId, schedule, at, commandId, now);
    let work: DispatchWork;
    try {
      work = prepareWork(this.ctx, command);
      if (work.workspaceId !== workspaceId)
        throw new CommandError("invalid_schedule_target", "Agent is no longer in the original workspace");
    } catch (error) {
      if (!(error instanceof CommandError)) throw error;
      return this.terminal(record, "rejected", error.message);
    }
    const live = this.store.liveRuns();
    if (
      live.some(
        ({ run }) => run.scheduleId === schedule.schedule.id || (work.agentId !== null && run.agentId === work.agentId),
      ) ||
      (work.agentId !== null && this.ctx.runtime.isActive(work.agentId))
    ) {
      return this.terminal(
        record,
        at === null ? "rejected" : "skipped",
        "Previous run is still active or awaiting confirmation",
      );
    }
    const next = { ...record, work, run: { ...record.run, agentId: work.agentId } };
    try {
      this.claim(next, null, undefined, true);
    } catch (error) {
      if (!(error instanceof CommandError) && !(error instanceof RuntimeError) && !(error instanceof AttachmentError))
        throw error;
      return this.terminal(next, "rejected", error.message);
    }
    return this.store.run(next.run.id)?.run ?? next.run;
  }

  private advanceCalendar(record: ScheduleRecord, now: number): void {
    const { schedule } = record;
    const first = schedule.nextAt;
    if (first === null) return;
    const last = previousOccurrence(schedule.cadence, schedule.timeZone, now);
    const recent = now - last <= this.lateAfterMs;
    const catchup = schedule.missedPolicy === "catchup" && now - last <= this.catchupWithinMs;
    const due = recent || catchup;
    const lastMissed = due ? previousOccurrence(schedule.cadence, schedule.timeZone, last - 1) : last;
    if (lastMissed >= first) {
      const missed = this.newRun(null, null, record, first, null, now);
      missed.run.missedThroughAt = lastMissed;
      this.terminal(missed, "skipped", "Host missed the scheduled trigger time");
    }
    if (due && last >= first) this.enqueueSchedule(record, last, null, null, now);
    this.store.saveSchedule({
      ...record,
      processedThroughAt: last,
      schedule: { ...schedule, nextAt: nextOccurrence(schedule.cadence, schedule.timeZone, now) },
    });
  }

  private canRun(record: RunRecord): boolean {
    const { run, work } = record;
    if (!this.authorized(record.authorityId, run.workspaceId, run.companionId ?? null, work?.command)) return false;
    if (
      work?.command.type === "agent.followUp.continue" &&
      (!run.workspaceId || !this.authorized(this.store.followUpAuthority(work.command.itemId), run.workspaceId))
    )
      return false;
    if (!run.scheduleId) return true;
    const plan = this.store.schedule(run.scheduleId);
    return (
      !!record.executionGrantId &&
      plan?.executionGrantId === record.executionGrantId &&
      plan.schedule.enabled &&
      plan.schedule.revision === run.scheduleRevision &&
      plan.schedule.deletedAt === null
    );
  }

  private claimOne(): boolean {
    const live = this.store.liveRuns();
    const first = live.find((record) => {
      if (record.run.status !== "queued" || !record.work) return false;
      if (!this.canRun(record)) {
        this.terminal(record, "rejected", "Schedule changed or its execution grant was revoked");
        return false;
      }
      return !(record.work.agentId && this.ctx.runtime.isActive(record.work.agentId));
    });
    if (!first) return false;
    try {
      this.claim(first);
    } catch (error) {
      if (!(error instanceof CommandError) && !(error instanceof RuntimeError) && !(error instanceof AttachmentError))
        throw error;
      this.terminal(first, "rejected", error.message);
    }
    return true;
  }

  private claim(
    record: RunRecord,
    explicitCallerPrincipal: AgentPrincipal | null = null,
    turnMeta?: TurnStartMeta,
    skipPrepare = false,
  ): Record<string, string> {
    if (!record.work) throw new Error("Queue entry is missing its work");
    const now = this.now();
    const agentId = record.authorityId?.startsWith("agent:") ? record.authorityId.slice("agent:".length) : null;
    const callerPrincipal =
      explicitCallerPrincipal ?? (agentId !== null ? (this.ctx.agentAccess?.principalForAgent(agentId) ?? null) : null);
    if (agentId !== null && !callerPrincipal) {
      throw new CommandError("forbidden", "Originating Agent is no longer active");
    }
    const result = dispatchWork(
      this.ctx,
      record.work.command,
      now,
      callerPrincipal,
      record.run.scheduleId ? { ...turnMeta, origin: "schedule" } : turnMeta,
      skipPrepare ? { skipPrepare: true } : undefined,
    );
    this.change(record, { ...result, status: "starting", admittedAt: this.now(), reason: null });
    return { runId: record.run.id, ...result };
  }
}
