import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import type {
  HostMaintenanceOperation as Operation,
  HostMaintenanceReview as Review,
  HostMaintenanceStatus as Status,
} from "@ramulus/core";
import { DESKTOP_HOST_PROTOCOL, type LocalHostBuild, type LocalHostOperation, type LocalHostStatus } from "./index.ts";
import { checkRelease, isNightlyHost, type ReleaseAsset, ReleaseError } from "./maintenance-feed.ts";
import {
  type ActivityLimit,
  type MaintenanceConfirmation,
  type MaintenanceRequest,
  type MaintenanceResult,
  withinLimit,
} from "./maintenance-ipc.ts";
import {
  type BuildSwitch,
  installSource,
  olderBuild,
  previousBuild,
  snapshotBuild,
  stageHost,
  type VerifiedBuild,
  verifiedHostTarget,
  verifyBuild,
  verifySwitch,
} from "./maintenance-releases.ts";
import { fileRevision, type Journal, type Observation, type ServiceConfig } from "./private-state.ts";

type Verify = (limit?: ActivityLimit) => Promise<MaintenanceConfirmation>;
const checkLifetimeMs = 15 * 60_000;

export interface MaintenanceTarget {
  build: LocalHostBuild;
  supervisor: string;
  supervisorRevision: string;
  selection?: BuildSwitch;
  automatic?: true;
}

interface Service {
  config: ServiceConfig;
  supervisor: string;
  supervisorRevision: string | null;
  journal: Journal;
  persist(): void;
  current(instanceId: string): boolean;
  available(): boolean;
  observe(): Promise<{ status: LocalHostStatus; observation: Observation }>;
  preflight(build: LocalHostBuild, selected?: VerifiedBuild): Promise<Preflight | undefined>;
  dispatch(op: Operation, target: MaintenanceTarget, impact: Review["impact"]): void;
  cancel(id: string): Promise<void>;
}

interface Preflight {
  releaseVersion: string | undefined;
  maintenanceProtocol: number | undefined;
  desktopHostProtocol?: number | undefined;
}

export function compatibleTarget(config: ServiceConfig, check: Preflight | undefined, version: string) {
  return (
    isNightlyHost(version) === (config.distribution === "nightly") &&
    check?.maintenanceProtocol === 1 &&
    check.releaseVersion === version &&
    (!config.desktopEntry || check.desktopHostProtocol === DESKTOP_HOST_PROTOCOL)
  );
}

interface ApprovedTarget {
  visible: Omit<Review, "expiresAt">;
  limit: ActivityLimit;
  instanceId: string;
  build: LocalHostBuild;
  supervisorRevision: string;
  automatic?: true;
  previous?: VerifiedBuild;
  asset?: ReleaseAsset;
}

interface Approval extends ApprovedTarget {
  visible: Review;
  checkedAt?: number;
  actor: string;
}

function activity(observation: Observation): Status["activity"] {
  if (observation.kind !== "connected") return null;
  return {
    activeAgents: observation.activeAgents,
    pendingAgents: observation.pendingAgents,
    busyJobs: observation.busyJobs ?? 0,
    agents: (observation.activeAgentSummaries ?? []).map(({ title, state }) => ({ title, state })),
  };
}

function limitFor(observation: Extract<Observation, { kind: "connected" }>): ActivityLimit {
  return {
    activeAgents: observation.activeAgents,
    pendingAgents: observation.pendingAgents,
    busyJobs: observation.busyJobs ?? 0,
    agents: (observation.activeAgentSummaries ?? []).map(({ id, title, state }) => ({ id, title, state })),
  };
}

function projectOperation(op: Operation, local: LocalHostOperation | undefined): Operation {
  if (!local) return op;
  const stop = local.steps[0];
  const start = local.steps[1];
  const phase = local.outcome === "pending" ? (stop?.state === "closed" ? "starting" : "stopping") : local.outcome;
  const failure =
    phase === "failed"
      ? (op.failure ?? start?.failure ?? stop?.failure ?? (stop?.state === "closed" ? "startup" : "shutdown"))
      : undefined;
  return {
    id: op.id,
    version: op.version,
    mode: op.mode,
    action: op.action,
    updatedAt: local.updatedAt,
    phase,
    ...(failure ? { failure } : {}),
    ...(phase === "starting" && start?.migration
      ? {
          progress: { completed: start.migration.completed, total: start.migration.total },
        }
      : {}),
  };
}

function failureFor(error: unknown, phase: Operation["phase"]): Operation["failure"] {
  if (error instanceof ReleaseError) return error.reason;
  if (/ENOSPC|insufficient disk space|SQLITE_FULL/i.test(String(error))) return "storage_full";
  if (phase === "downloading") return "download";
  if (phase === "verifying") return "integrity";
  if (
    error instanceof Error &&
    (("killed" in error && error.killed === true) || ("code" in error && error.code === "ETIMEDOUT"))
  )
    return "preflight_timeout";
  return "database_check";
}

function maintenanceIssue(status: LocalHostStatus, outdated: boolean): Status["issue"] {
  if (!status.candidate) return "runtime_missing";
  if (status.operation?.outcome === "unknown") return "unresolved_operation";
  if (outdated) return "build_outdated";
  return status.autoUpgrade?.failedRevision ? "previous_failure" : null;
}

/** The supervisor owns the review, the download and the original operation across browser disconnects. */
export class Maintenance {
  private readonly service: Service;
  private readonly source: Status["source"];
  private readonly reviews = new Map<string, Approval>();
  private checked:
    | {
        at: number;
        instanceId: string;
        supervisor: string | null;
        build: string;
        update: Status["update"];
        asset?: ReleaseAsset;
      }
    | undefined;
  private checking: Promise<void> | undefined;
  private active: { op: Operation; verify: Verify; release: () => void } | undefined;

  constructor(service: Service) {
    this.service = service;
    this.source = installSource(service.config);
    // The authorizing child and its live session disappeared. Never resume a queued write on a new instance.
    for (const op of service.journal.maintenance ?? []) {
      if (!service.journal.operations[op.id] && !["failed", "complete", "cancelled", "unknown"].includes(op.phase)) {
        op.phase = "failed";
        op.failure = "interrupted";
        op.updatedAt = Date.now();
      }
    }
  }

  get pending() {
    return Boolean(this.active);
  }

  private record(id?: string) {
    const records = this.service.journal.maintenance;
    return id ? records?.find((op) => op.id === id) : records?.[0];
  }

  private sync(op: Operation, phase: Operation["phase"], failure?: Operation["failure"]) {
    if (failure === "integrity") this.checked = undefined;
    op.phase = phase;
    op.updatedAt = Date.now();
    delete op.progress;
    if (failure) op.failure = failure;
    this.service.persist();
  }

  private finish(id: string) {
    if (this.active?.op.id !== id) return;
    const { release } = this.active;
    this.active = undefined;
    release();
  }

  settled(local: LocalHostOperation) {
    const op = this.record(local.id);
    if (op) Object.assign(op, projectOperation(op, local));
  }

  preflightFailed(id: string, error: unknown) {
    this.drop(id, failureFor(error, "preflight"));
  }

  drop(id: string, reason: "cancelled" | Operation["failure"] = "changed") {
    if (this.active?.op.id !== id) return;
    const op = this.active.op;
    this.finish(id);
    if (reason === "cancelled") this.sync(op, "cancelled");
    else this.sync(op, "failed", reason);
  }

  admitted(id: string) {
    if (this.active?.op.id !== id) return;
    this.active.op.phase = "stopping";
    this.finish(id);
  }

  async confirm(id: string, limit?: ActivityLimit): Promise<MaintenanceConfirmation> {
    const active = this.active;
    if (active?.op.id !== id) return "denied";
    const result = await active.verify(limit);
    return this.active === active ? result : "denied";
  }

  private async check(status: LocalHostStatus) {
    const { instance, candidate } = status;
    if (!instance || !candidate) throw new Error("No candidate");
    if (isNightlyHost(instance.version) !== (this.service.config.distribution === "nightly"))
      throw new ReleaseError("integrity");
    const revision = fileRevision(this.service.supervisor);
    const build = candidate.revision;
    let update: Status["update"] = null;
    let asset: ReleaseAsset | undefined;
    if (instance.entryRevision !== build || revision !== this.service.supervisorRevision) {
      const installed = await this.service.preflight(candidate);
      if (
        !installed?.releaseVersion ||
        !compatibleTarget(this.service.config, installed, installed.releaseVersion) ||
        olderBuild(candidate.entry, instance.version)
      )
        throw new ReleaseError("integrity");
      update = { kind: "installed", version: installed.releaseVersion };
    } else if (this.source === "npm" || this.source === "desktop") {
      const release = await checkRelease(
        instance.version,
        this.service.config.desktopEntry ? "desktop-host" : this.source,
      );
      if (release) {
        update = { kind: release.kind, version: release.version };
        if (release.kind === "download") asset = release.asset;
      }
    }
    this.checked = {
      at: Date.now(),
      instanceId: instance.id,
      supervisor: revision,
      build,
      update,
      ...(asset ? { asset } : {}),
    };
  }

  private describe(status: LocalHostStatus, observation: Observation, id?: string): Status {
    const { instance, candidate, deferredRestart: queued } = status;
    const supervisor = fileRevision(this.service.supervisor);
    const current =
      this.checked &&
      this.checked.build === candidate?.revision &&
      this.checked.instanceId === instance?.id &&
      this.checked.supervisor === supervisor &&
      Date.now() - this.checked.at < checkLifetimeMs
        ? this.checked
        : undefined;
    const outdated = instance?.entryRevision !== candidate?.revision || this.service.supervisorRevision !== supervisor;
    const previous =
      this.source === "npm" || this.service.config.desktopEntry ? previousBuild(this.service.config) : null;
    const record = this.record(id);
    const op = record ? projectOperation(record, this.service.journal.operations[record.id]) : null;
    const localWait = queued && !id && queued.id !== op?.id;
    return {
      protocol: 1,
      version: instance?.version ?? this.service.journal.managed?.version ?? "unknown",
      source: this.source,
      state:
        !instance?.managed || observation.kind !== "connected" || status.state === "unconfirmed"
          ? "unconfirmed"
          : !this.service.available() || this.pending || queued
            ? "busy"
            : "running",
      issue: maintenanceIssue(status, outdated),
      activity: activity(observation),
      checkedAt: current?.at ?? null,
      update: current?.update ?? null,
      previousVersion: previous?.version ?? null,
      operation: localWait ? null : op,
    };
  }

  async request(request: MaintenanceRequest, verify: Verify, release: () => void): Promise<MaintenanceResult> {
    const { command, actor, instanceId } = request;
    let retained = false;
    try {
      if (!this.service.current(instanceId)) return { error: "changed" };
      let { status, observation } = await this.service.observe();
      if (!this.service.current(instanceId)) return { error: "changed" };
      if (command.type === "status") return { status: this.describe(status, observation, command.id) };
      if (command.type === "apply" && this.record(command.id)) {
        return { status: this.describe(status, observation, command.id) };
      }
      if (command.type === "cancel") {
        if (status.deferredRestart?.id !== command.id || this.record(command.id)?.phase !== "waiting")
          return { error: "changed" };
        await this.service.cancel(command.id);
        ({ status, observation } = await this.service.observe());
        return { status: this.describe(status, observation, command.id) };
      }
      const { instance, candidate } = status;
      const impact = activity(observation);
      if (
        !this.service.available() ||
        this.pending ||
        instance?.id !== instanceId ||
        !instance.managed ||
        !impact ||
        observation.kind !== "connected" ||
        !candidate ||
        status.operation?.outcome === "unknown" ||
        !status.actions.includes("restart")
      )
        return { error: "changed" };
      if (command.type === "check") {
        try {
          this.checking ??= this.check(status).finally(() => {
            this.checking = undefined;
          });
          await this.checking;
        } catch (error) {
          this.checked = undefined;
          if (
            instance.entryRevision !== candidate.revision ||
            fileRevision(this.service.supervisor) !== this.service.supervisorRevision
          ) {
            const reason = failureFor(error, "preflight");
            if (reason === "preflight_timeout" || reason === "database_check" || reason === "storage_full")
              return { error: reason };
            return { error: "unsupported" };
          }
          return { error: "check_failed" };
        }
        ({ status, observation } = await this.service.observe());
        return this.service.current(instanceId) ? { status: this.describe(status, observation) } : { error: "changed" };
      }
      const now = Date.now();
      for (const [id, review] of this.reviews) if (review.visible.expiresAt <= now) this.reviews.delete(id);
      const supervisorRevision = fileRevision(this.service.supervisor);
      if (!supervisorRevision) return { error: "changed" };
      if (command.type === "review") {
        if (this.reviews.size >= 64 || this.checking) return { error: "unavailable" };
        const state = this.describe(status, observation);
        const { version, action, mode } = command;
        const previous =
          action === "rollback" && (this.source === "npm" || this.service.config.desktopEntry)
            ? previousBuild(this.service.config)
            : null;
        if (
          (action === "restart" && (version !== instance.version || state.issue === "build_outdated")) ||
          (action === "rollback" && (previous?.version !== version || state.issue === "build_outdated")) ||
          (action === "update" &&
            (state.update?.version !== version ||
              state.update.kind === "desktop" ||
              !state.checkedAt ||
              now - state.checkedAt >= checkLifetimeMs))
        )
          return { error: "changed" };
        const visible: Review = { id: randomUUID(), version, action, mode, expiresAt: now + 90_000, impact };
        const asset = action === "update" ? this.checked?.asset : null;
        this.reviews.set(visible.id, {
          visible,
          actor,
          instanceId,
          build: candidate,
          supervisorRevision,
          limit: limitFor(observation),
          ...(action === "update" && state.checkedAt ? { checkedAt: state.checkedAt } : {}),
          ...(previous ? { previous } : {}),
          ...(asset ? { asset } : {}),
        });
        return { status: { ...state, review: visible } };
      }
      if (command.type !== "apply") return { error: "unsupported" };
      const approval = this.reviews.get(command.id);
      if (
        !approval ||
        approval.instanceId !== instanceId ||
        approval.actor !== actor ||
        approval.build.revision !== candidate.revision ||
        approval.build.entry !== candidate.entry ||
        approval.supervisorRevision !== supervisorRevision ||
        (approval.visible.action === "update" &&
          (this.checking ||
            !this.checked ||
            this.checked.at !== approval.checkedAt ||
            now - this.checked.at >= checkLifetimeMs ||
            this.checked.asset?.digest !== approval.asset?.digest ||
            this.checked.update?.version !== approval.visible.version)) ||
        (approval.visible.mode === "now" && !withinLimit(approval.limit, observation))
      )
        return { error: "changed" };
      retained = this.begin(approval, instance.version, verify, release);
      return { status: this.describe(status, observation, approval.visible.id) };
    } finally {
      if (!retained && command.type === "apply") release();
    }
  }

  /** Local supervisor only. Network requests cannot provide this authorization. */
  async schedulePatch(instanceId: string, asset: ReleaseAsset, verify: Verify) {
    const { status, observation } = await this.service.observe();
    const { instance, candidate } = status;
    const impact = activity(observation);
    const revision = fileRevision(this.service.supervisor);
    if (
      (!this.service.config.desktopEntry && this.source !== "npm") ||
      !this.service.available() ||
      !this.service.current(instanceId) ||
      this.checking ||
      this.pending ||
      [...this.reviews.values()].some((r) => r.visible.expiresAt > Date.now()) ||
      instance?.id !== instanceId ||
      !instance.managed ||
      !candidate ||
      candidate.revision !== instance.entryRevision ||
      !revision ||
      revision !== this.service.supervisorRevision ||
      !impact ||
      observation.kind !== "connected" ||
      status.operation?.outcome === "unknown" ||
      !status.actions.includes("restart") ||
      this.service.journal.maintenance?.some(
        (op) =>
          op.version === asset.version &&
          (op.phase === "cancelled" ||
            op.phase === "unknown" ||
            op.phase === "complete" ||
            (op.phase === "failed" && op.failure !== "authorization" && op.failure !== "download")),
      )
    )
      return;
    const approval: ApprovedTarget = {
      visible: {
        id: randomUUID(),
        action: "update",
        mode: "idle",
        version: asset.version,
        impact,
      },
      instanceId,
      build: candidate,
      supervisorRevision: revision,
      asset,
      limit: limitFor(observation),
      automatic: true,
    };
    this.begin(approval, instance.version, verify, () => {});
  }

  private begin(approval: ApprovedTarget, running: string, verify: Verify, release: () => void) {
    this.reviews.clear();
    const { id, version, mode, action } = approval.visible;
    const op: Operation = {
      id,
      version,
      mode,
      action,
      phase: approval.asset ? "downloading" : "preflight",
      updatedAt: Date.now(),
    };
    const journal = this.service.journal;
    journal.maintenance = [op, ...(journal.maintenance ?? [])].slice(0, 50);
    try {
      this.service.persist();
    } catch (error) {
      op.phase = "failed";
      op.failure = failureFor(error, "preflight");
      return false;
    }
    this.active = { op, verify, release };

    void this.prepare(approval, op, running).catch((error) => {
      this.finish(id);
      try {
        this.sync(op, "failed", failureFor(error, op.phase));
      } catch {
        // Preserve the in-memory failure if the private journal also ran out of space.
      }
    });
    return true;
  }

  private async prepare(approval: ApprovedTarget, op: Operation, running: string) {
    const { config } = this.service;
    let target: MaintenanceTarget = {
      build: approval.build,
      supervisor: this.service.supervisor,
      supervisorRevision: approval.supervisorRevision,
    };
    if (approval.asset || approval.previous) {
      // Return the durable operation ID over IPC before hashing either runtime tree.
      await nextTurn();
      if (!this.service.current(approval.instanceId) || !this.service.available()) return this.drop(op.id);
      if (approval.automatic && (await this.confirm(op.id)) !== "approved") return this.drop(op.id, "authorization");
      const previous =
        verifiedHostTarget(config, approval.build) ?? snapshotBuild(config, approval.build.entry, running);
      if (previous.version !== running || previous.build.revision !== approval.build.revision) return this.drop(op.id);
      const active = approval.previous
        ? verifyBuild(config, approval.previous)
        : await stageHost(
            config,
            approval.asset as ReleaseAsset,
            (completed, total) => {
              op.progress = { completed, total };
            },
            () => this.sync(op, "verifying"),
          );
      target = {
        build: active.build,
        supervisor: join(dirname(active.build.entry), "supervisor.mjs"),
        supervisorRevision: active.supervisorRevision,
        selection: { active, previous },
        ...(approval.automatic ? { automatic: true } : {}),
      };
    }
    if (!this.service.current(approval.instanceId) || !this.service.available()) return this.drop(op.id);
    if ((await this.confirm(op.id)) !== "approved") return this.drop(op.id, "authorization");
    if (op.mode === "idle") {
      this.sync(op, "waiting");
    } else {
      this.sync(op, "preflight");
      const metadata = await this.service.preflight(target.build, target.selection?.active);
      if (target.selection) verifySwitch(config, target.selection);
      if (op.action !== "restart" && !compatibleTarget(config, metadata, op.version)) return this.drop(op.id);
      const { status, observation } = await this.service.observe();
      if (
        !status.actions.includes("restart") ||
        status.instance?.id !== approval.instanceId ||
        observation.kind !== "connected" ||
        !withinLimit(approval.limit, observation)
      )
        return this.drop(op.id);
      const result = await this.confirm(op.id, limitFor(observation));
      if (result !== "approved") return this.drop(op.id, result === "denied" ? "authorization" : "changed");
    }
    if (
      !this.service.current(approval.instanceId) ||
      !this.service.available() ||
      fileRevision(target.supervisor) !== target.supervisorRevision
    )
      return this.drop(op.id);
    this.service.dispatch(op, target, approval.visible.impact);
  }
}
