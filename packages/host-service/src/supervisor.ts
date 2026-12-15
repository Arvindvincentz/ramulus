import { type ChildProcess, execFile, spawn } from "node:child_process";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  openSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify, stripVTControlCharacters } from "node:util";
import type { HostMaintenanceOperation, HostMaintenanceReview } from "@ramulus/core";
import type {
  LocalHostAction,
  LocalHostAutoUpgradeState,
  LocalHostBuild,
  LocalHostDeferRestartRequest,
  LocalHostDeferRestartResult,
  LocalHostDeferredRestart,
  LocalHostInstance,
  LocalHostOperation,
  LocalHostReview,
  LocalHostStatus,
  LocalHostStep,
} from "./index.ts";
import { DESKTOP_HOST_PROTOCOL } from "./index.ts";
import { readMacSession } from "./mac-session.ts";
import { compatibleTarget, Maintenance, type MaintenanceTarget } from "./maintenance.ts";
import { ReleaseError } from "./maintenance-feed.ts";
import { confirmMaintenance, idleLimit, type MaintenanceRequest } from "./maintenance-ipc.ts";
import {
  type BuildSwitch,
  buildEnv,
  confirmBundledUpgrade,
  desktopBundle,
  desktopVersion,
  olderBuild,
  saveSelection,
  type VerifiedBuild,
  verifiedHostTarget,
  verifySwitch,
} from "./maintenance-releases.ts";
import { canonicalizeNodeExecutable, isVersionedNodePath } from "./node-path.ts";
import {
  candidateBuild,
  type Discovery,
  discoveryPath,
  fileRevision,
  type JournalHandoff,
  journalPath,
  localUrl,
  type Observation,
  observe,
  processExists,
  pruneJournalOperations,
  readClosure,
  readJournal,
  readJson,
  rotateLogFileIfOversized,
  type ServiceConfig,
  serviceDir,
  serviceId,
  stripEphemeralDesktopEnv,
  writeJson,
} from "./private-state.ts";
import {
  acquireServiceLease,
  HOST_SHUTDOWN_DEADLINE_MS,
  MANAGED_HOST_LIVENESS_VERSION,
  type ManagedHostLivenessPing,
  type ManagedHostLivenessPong,
} from "./runtime.ts";
import { isSessionEndpoint, runSessionLauncher } from "./session-launch.ts";
import { sanitizeTempDirEnv } from "./shell-env.ts";
import { serviceStatus } from "./status.ts";

const startTimeout = (() => {
  const raw = Number(process.env.RAMULUS_HOST_START_TIMEOUT_MS);
  return Number.isFinite(raw) && raw >= 500 && raw <= 120_000 ? Math.floor(raw) : 20_000;
})();
const migrationStartTimeout = (() => {
  const raw = Number(process.env.RAMULUS_HOST_MIGRATION_TIMEOUT_MS);
  return Number.isFinite(raw) && raw >= 1_000 && raw <= 1_800_000 ? Math.floor(raw) : 300_000;
})();
const stopTimeout = (() => {
  const raw = Number(process.env.RAMULUS_HOST_STOP_TIMEOUT_MS);
  return Number.isFinite(raw) && raw >= 500 && raw <= 60_000 ? Math.floor(raw) : 12_000;
})();
const cleanClosureExitGraceMs = 1_500;
const reviewLife = 90_000;
const directoryLease = "supervisor.lease";
const preflightReuseWindowMs = 1_000;
const handoffFreshnessMs = 30_000;
const deferPollIntervalMs = (() => {
  const raw = Number(process.env.RAMULUS_HOST_DEFER_POLL_MS);
  return Number.isFinite(raw) && raw >= 50 && raw <= 5_000 ? Math.floor(raw) : 1_000;
})();
const deferIdleTicks = (() => {
  const raw = Number(process.env.RAMULUS_HOST_DEFER_IDLE_TICKS);
  return Number.isFinite(raw) && raw >= 1 && raw <= 30 ? Math.floor(raw) : 3;
})();
const buildWatchIntervalMs = (() => {
  const raw = Number(process.env.RAMULUS_HOST_BUILD_WATCH_MS);
  return Number.isFinite(raw) && raw >= 100 && raw <= 300_000 ? Math.floor(raw) : 30_000;
})();
const healthyUptimeThresholdMs = (() => {
  const raw = Number(process.env.RAMULUS_HOST_HEALTHY_UPTIME_MS);
  return Number.isFinite(raw) && raw >= 200 && raw <= 120_000 ? Math.floor(raw) : 30_000;
})();
const crashRetryBaseMs = (() => {
  const raw = Number(process.env.RAMULUS_HOST_CRASH_RETRY_BASE_MS);
  return Number.isFinite(raw) && raw >= 50 && raw <= 30_000 ? Math.floor(raw) : 1_000;
})();
const crashWindowMs = (() => {
  const raw = Number(process.env.RAMULUS_HOST_CRASH_WINDOW_MS);
  return Number.isFinite(raw) && raw >= 1_000 && raw <= 3_600_000 ? Math.floor(raw) : 5 * 60_000;
})();
const maxAutoRestarts = (() => {
  const raw = Number(process.env.RAMULUS_HOST_MAX_AUTO_RESTARTS);
  return Number.isFinite(raw) && raw >= 0 && raw <= 20 ? Math.floor(raw) : 4;
})();
const livenessWatchIntervalMs = (() => {
  const raw = Number(process.env.RAMULUS_HOST_LIVENESS_WATCH_MS);
  if (raw === 0) return 0;
  return Number.isFinite(raw) && raw >= 100 && raw <= 300_000 ? Math.floor(raw) : 30_000;
})();
const livenessFailureThreshold = (() => {
  const raw = Number(process.env.RAMULUS_HOST_LIVENESS_FAILURES);
  return Number.isFinite(raw) && raw >= 1 && raw <= 20 ? Math.floor(raw) : 3;
})();
const livenessProbeTimeoutMs = Math.min(5_000, livenessWatchIntervalMs);
const watchdogShutdownGraceMs = Math.max(stopTimeout, HOST_SHUTDOWN_DEADLINE_MS + 1_000);

interface HandoffSpec {
  nextEntry: string;
  nextSupervisorEntry: string;
  nextBuiltinsDir?: string;
  nextBundledRuntimesDir?: string;
}

interface RestartContext {
  selection?: BuildSwitch;
  maintenanceVersion?: string;
  reason: "build_outdated" | "operator";
  trigger: "auto" | "operator";
  targetRevisionKey: string;
  handoff?: HandoffSpec;
}

function emptyAutoUpgrade(): LocalHostAutoUpgradeState {
  return {
    attemptedRevision: null,
    failedRevision: null,
    failedMessage: null,
    dismissedRevision: null,
    updatedAt: null,
  };
}

function isObservationIdle(observation: Observation): boolean {
  return (
    observation.kind === "connected" &&
    observation.activeAgents === 0 &&
    observation.pendingAgents === 0 &&
    (observation.busyJobs ?? 0) === 0
  );
}

function computeUpgradeRevisionKey(hostRevision: string, supervisorRevision: string | null): string {
  return supervisorRevision ? `${hostRevision}:${supervisorRevision}` : hostRevision;
}

function isExecutablePath(candidate: string): boolean {
  try {
    accessSync(candidate, process.platform === "win32" ? constants.F_OK : constants.X_OK);
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function findLiveNodeOnPath(env: NodeJS.ProcessEnv): string | null {
  const rawPath = env.PATH ?? env.Path ?? "";
  if (!rawPath) return null;
  const sep = process.platform === "win32" ? ";" : delimiter;
  const names = process.platform === "win32" ? ["node.exe", "node.cmd", "node"] : ["node"];
  for (const segment of rawPath.split(sep)) {
    const dir = segment.trim().replace(/^"(.*)"$/, "$1");
    if (!dir) continue;
    for (const name of names) {
      const candidate = join(dir, name);
      if (isExecutablePath(candidate)) return canonicalizeNodeExecutable(candidate);
    }
  }
  return null;
}

function safeRealpath(value: string): string {
  try {
    return realpathSync(value);
  } catch {
    return value;
  }
}

function validateExistingPath(raw: unknown, kind: "file" | "dir"): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || !isAbsolute(trimmed)) return undefined;
  try {
    const resolved = realpathSync(trimmed);
    const st = statSync(resolved);
    if (kind === "file" ? st.isFile() : st.isDirectory()) return resolved;
  } catch {
    return undefined;
  }
  return undefined;
}

interface StartPreflight {
  expectedHostId?: string;
  observation: Observation;
  build: LocalHostBuild | null;
  observedAt: number;
}

interface ManagedProcess {
  launcher?: { sessionId: string; pid: number; socket: string };
  child: ChildProcess;
  id: string;
  startedAt: number;
  ended: boolean;
  ready: boolean;
  supportsLiveness: boolean;
  watchdogRestartRequested: boolean;
  migrationStatus: string | null;
  migration?: LocalHostStep["migration"];
  lastProgressAt?: number;
  idleReservation?: boolean;
  logPath: string;
  logOffset: number;
  killedAfterCleanClosure?: boolean;
  error?: Error;
}

function extractStartupFailure(logPath: string, offset: number): string | null {
  try {
    const size = statSync(logPath).size;
    if (size <= offset) return null;
    const len = Math.min(size - offset, 8192);
    const start = size - len;
    const buf = Buffer.alloc(len);
    const fd = openSync(logPath, "r");
    try {
      readSync(fd, buf, 0, len, start);
    } finally {
      closeSync(fd);
    }
    const text = stripVTControlCharacters(buf.toString("utf8"));
    const lines = text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i] ?? "";
      const m = /^(?:[A-Z]\w*)?Error:\s*(.+)$/.exec(line);
      if (m?.[1]?.trim()) return m[1].trim().slice(0, 240);
    }
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i] ?? "";
      if (
        line.startsWith("at ") ||
        line.startsWith("Node.js v") ||
        line.startsWith("file://") ||
        line === "^" ||
        line.startsWith("throw ")
      ) {
        continue;
      }
      return line.slice(0, 240);
    }
    return null;
  } catch {
    return null;
  }
}

function isAction(action: unknown): action is LocalHostAction {
  return action === "start" || action === "stop" || action === "restart";
}

function actionSteps(action: LocalHostAction): LocalHostStep[] {
  const step = (phase: LocalHostStep["action"], state: LocalHostStep["state"]): LocalHostStep => ({
    action: phase,
    state,
    instanceId: null,
    message: null,
  });
  if (action === "restart") return [step("stop", "acknowledged"), step("start", "not_requested")];
  return [step(action, "acknowledged")];
}

function send(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, {
    "content-type": "application/json",
    "cache-control": "no-store",
    connection: "close",
  });
  response.end(JSON.stringify(body));
}

async function body(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request) {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += data.length;
    if (bytes > 4096) throw new Error("Local Host control request is too large");
    chunks.push(data);
  }
  const result = JSON.parse(Buffer.concat(chunks).toString()) as unknown;
  if (!result || typeof result !== "object" || Array.isArray(result)) throw new Error("Invalid local Host request");
  return result as Record<string, unknown>;
}

class Supervisor {
  private readonly config: ServiceConfig;
  private readonly releaseLease: () => void;
  private readonly token = randomBytes(32).toString("hex");
  private readonly journal;
  private readonly maintenance: Maintenance;
  private readonly reviews = new Map<string, LocalHostReview>();
  private readonly startupSupervisorEntry = safeRealpath(process.argv[1] || fileURLToPath(import.meta.url));
  private readonly startupSupervisorRevision = fileRevision(this.startupSupervisorEntry);
  private server: ReturnType<typeof createServer> | null = null;
  private owned: ManagedProcess | null = null;
  private busy = false;
  private executing = false;
  private closing = false;
  private deferredRestart: LocalHostDeferredRestart | null = null;
  private deferredMeta: RestartContext | null = null;
  private deferIdleStreak = 0;
  private deferPollTimer: ReturnType<typeof setInterval> | null = null;
  private deferPollInFlight = false;
  private autoUpgradeWatch: boolean;
  private buildWatchTimer: ReturnType<typeof setInterval> | null = null;
  private buildWatchInFlight = false;
  private activeAutoUpgradeKey: string | null = null;
  private activeAutoUpgradeStartedAt: number | null = null;
  private recentCrashTimestamps: number[] = [];
  private crashRestartTimer: ReturnType<typeof setTimeout> | null = null;
  private livenessWatchTimer: ReturnType<typeof setInterval> | null = null;
  private livenessWatchInFlight = false;
  private consecutiveLivenessFailures = 0;
  private lastLivenessCheckAt: number | null = null;
  private lastWatchdogRestartAt: number | null = null;
  private parentWatchTimer: ReturnType<typeof setInterval> | null = null;

  constructor(config: ServiceConfig, releaseLease: () => void) {
    // A supervisor handed off by a pre-feature Desktop has no desktopEntry yet.
    if (!config.desktopEntry && !process.env.RAMULUS_HOST_ENTRY?.trim()) {
      const bundle = desktopBundle(config.entry);
      if (bundle) config.desktopEntry = bundle;
    }
    this.config = config;
    this.releaseLease = releaseLease;
    this.journal = readJournal(config.home);
    this.autoUpgradeWatch = Boolean(config.autoUpgradeWatch);
    this.maintenance = new Maintenance({
      config,
      supervisor: this.startupSupervisorEntry,
      supervisorRevision: this.startupSupervisorRevision,
      journal: this.journal,
      persist: () => this.persist(),
      current: (id) =>
        this.owned?.id === id &&
        this.owned.ready &&
        !this.owned.ended &&
        !this.owned.watchdogRestartRequested &&
        this.journal.managed?.id === id &&
        !this.closing,
      available: () => !this.busy && !this.closing && !this.deferredRestart,
      observe: () => this.readStatus(),
      preflight: (build, selected) => this.checkReplacement(build, undefined, selected),
      dispatch: (op, target, impact) => this.dispatchMaintenance(op, target, impact),
      cancel: async (id) => {
        if (this.deferredRestart?.id !== id) throw new Error("Deferred restart changed");
        await this.cancelDeferredRestart();
      },
    });
  }

  private dispatchMaintenance(
    op: HostMaintenanceOperation,
    target: MaintenanceTarget,
    impact: HostMaintenanceReview["impact"],
  ) {
    const { build, supervisor, supervisorRevision, selection } = target;
    if (
      candidateBuild({ ...this.config, entry: build.entry })?.revision !== build.revision ||
      fileRevision(supervisor) !== supervisorRevision
    )
      return this.maintenance.drop(op.id);
    const handoff = !!selection || supervisorRevision !== this.startupSupervisorRevision;
    const context: RestartContext = {
      reason: op.action === "restart" ? "operator" : "build_outdated",
      trigger: "operator",
      targetRevisionKey: computeUpgradeRevisionKey(build.revision, supervisorRevision),
      ...(selection ? { selection } : {}),
      ...(op.action !== "restart" ? { maintenanceVersion: op.version } : {}),
      ...(handoff ? { handoff: { nextEntry: build.entry, nextSupervisorEntry: supervisor } } : {}),
    };
    if (op.mode === "idle") {
      this.deferredRestart = {
        id: op.id,
        reason: context.reason,
        trigger: context.trigger,
        requestedAt: Date.now(),
        targetBuild: build,
        activeAgents: impact.activeAgents,
        pendingAgents: impact.pendingAgents,
        busyJobs: impact.busyJobs,
        handoffSupervisor: handoff,
      };
      this.deferredMeta = context;
      this.deferIdleStreak = 0;
      this.startDeferPoll();
      return;
    }
    this.maintenance.admitted(op.id);
    this.clearCrashAutoRestart();
    this.busy = true;
    this.admit("restart", op.id, build, undefined, context);
  }

  private handleMaintenance(owned: ManagedProcess, request: MaintenanceRequest) {
    const { child, id: instanceId } = owned;
    const { requestId } = request;
    if (
      owned !== this.owned ||
      owned.ended ||
      !owned.ready ||
      !serviceId(requestId) ||
      !/^[a-f0-9]{64}$/.test(request.actor) ||
      !request.command
    )
      return;
    const post = (type: string, body: Record<string, unknown>) => {
      if (!child.connected || owned.ended) return;
      child.send({ type, requestId, instanceId, ...body }, () => {});
    };
    void this.maintenance
      .request(
        request,
        (limit) => confirmMaintenance(child, instanceId, requestId, limit),
        () => post("maintenance.release", { proof: requestId }),
      )
      .then(
        (result) => post("maintenance.result", { result }),
        () => post("maintenance.result", { result: { error: "unavailable" } }),
      );
  }

  private resolveRuntimeNode(env: NodeJS.ProcessEnv): { node: string; electronAsNode: boolean } {
    if (this.config.electronAsNode) {
      if (isExecutablePath(this.config.node)) {
        return { node: this.config.node, electronAsNode: true };
      }
      const fallbackNode = findLiveNodeOnPath(env);
      if (fallbackNode) {
        return { node: fallbackNode, electronAsNode: false };
      }
      return { node: this.config.node, electronAsNode: true };
    }
    const configured = canonicalizeNodeExecutable(this.config.node);
    if (!isVersionedNodePath(configured) && isExecutablePath(configured)) {
      return { node: configured, electronAsNode: false };
    }
    const liveNode = findLiveNodeOnPath(env);
    if (liveNode) {
      return { node: liveNode, electronAsNode: false };
    }
    if (isExecutablePath(configured)) {
      return { node: configured, electronAsNode: false };
    }
    return { node: configured || "node", electronAsNode: false };
  }

  private persist() {
    pruneJournalOperations(this.journal);
    writeJson(journalPath(this.config.home), this.journal);
  }

  private safePersist(context: string) {
    try {
      this.persist();
    } catch (error) {
      process.stderr.write(
        `[ramulus-supervisor] failed to persist journal during ${context}: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    }
  }

  private latest() {
    const id = this.journal.latest;
    return id ? (this.journal.operations[id] ?? null) : null;
  }

  private step(op: LocalHostOperation, index: number, patch: Partial<LocalHostStep>) {
    const previous = op.steps[index];
    if (!previous) throw new Error("Missing local Host operation step");
    op.steps[index] = { ...previous, ...patch };
    op.updatedAt = Date.now();
    this.persist();
  }

  private settle(op: LocalHostOperation, outcome: LocalHostOperation["outcome"]) {
    op.updatedAt = Date.now();
    op.settled = outcome === "complete" || outcome === "failed";
    op.outcome = outcome;
    this.maintenance.settled(op);
    this.persist();
  }

  private closure(instance: LocalHostInstance) {
    return readClosure(this.config.home, instance);
  }

  private recover(observation?: Observation, allowWhileBusy = false) {
    const original = this.latest();
    const managed = this.journal.managed;
    if (this.owned || this.executing || (this.busy && !allowWhileBusy)) return;
    const closure = managed ? this.closure(managed) : null;
    const deadManaged = !!managed?.pid && !processExists(managed.pid);
    const clean = !!closure?.clean && deadManaged;
    if (clean) {
      this.journal.managed = null;
      this.journal.terminalState = "closed";
    } else if (deadManaged && observation?.kind === "absent" && (!original || original.settled)) {
      // Unclean process death (OS reboot / SIGKILL) with no unsettled operation and free listen port.
      this.journal.managed = null;
      if (this.journal.terminalState !== "cleanup_failed") this.journal.terminalState = "closed";
      this.persist();
      return;
    }
    if (!original || original.settled) {
      if (clean) this.persist();
      return;
    }
    const index = original.steps.findIndex((step) => !["closed", "ready", "not_requested"].includes(step.state));
    const step = original.steps[index];
    if (clean) {
      if (step)
        this.step(original, index, {
          state: step.action === "stop" ? "closed" : "failed",
          message: "The original instance exited after closing its tracked resources",
        });
      this.settle(original, original.action === "stop" ? "complete" : "failed");
    } else if (original.outcome !== "unknown") {
      if (step)
        this.step(original, index, {
          state: "unresolved",
          message: "Supervisor restarted before the original operation was confirmed",
        });
      this.settle(original, "unknown");
    }
  }

  private autoUpgradeState(): LocalHostAutoUpgradeState {
    if (!this.journal.autoUpgrade) this.journal.autoUpgrade = emptyAutoUpgrade();
    return this.journal.autoUpgrade;
  }

  private recordAutoUpgradeAttempt(targetRevisionKey: string) {
    this.journal.autoUpgrade = {
      attemptedRevision: targetRevisionKey,
      failedRevision: null,
      failedMessage: null,
      dismissedRevision: null,
      updatedAt: Date.now(),
    };
    this.persist();
  }

  private recordAutoUpgradeFailure(targetRevisionKey: string, message: string | null) {
    const prev = this.autoUpgradeState();
    this.journal.autoUpgrade = {
      ...prev,
      attemptedRevision: targetRevisionKey,
      failedRevision: targetRevisionKey,
      failedMessage: message,
      updatedAt: Date.now(),
    };
    this.persist();
  }

  private clearAutoUpgradeGuard(targetRevisionKey: string) {
    const prev = this.journal.autoUpgrade;
    if (!prev) return;
    let changed = false;
    const next: LocalHostAutoUpgradeState = { ...prev };
    if (next.dismissedRevision === targetRevisionKey) {
      next.dismissedRevision = null;
      changed = true;
    }
    if (next.failedRevision === targetRevisionKey) {
      next.failedRevision = null;
      next.failedMessage = null;
      changed = true;
    }
    if (next.attemptedRevision === targetRevisionKey) {
      next.attemptedRevision = null;
      changed = true;
    }
    if (changed) {
      next.updatedAt = Date.now();
      this.journal.autoUpgrade = next;
      this.persist();
    }
  }

  private clearDeferredRestart(cancelled = false) {
    if (this.deferredRestart) this.maintenance.drop(this.deferredRestart.id, cancelled ? "cancelled" : "changed");
    this.deferredRestart = null;
    this.deferredMeta = null;
    this.deferIdleStreak = 0;
    if (this.deferPollTimer) {
      clearInterval(this.deferPollTimer);
      this.deferPollTimer = null;
    }
  }

  private stopBuildWatch() {
    if (this.buildWatchTimer) {
      clearInterval(this.buildWatchTimer);
      this.buildWatchTimer = null;
    }
  }

  private clearCrashAutoRestart() {
    if (this.crashRestartTimer) {
      clearTimeout(this.crashRestartTimer);
      this.crashRestartTimer = null;
    }
  }

  private stopLivenessWatch() {
    if (this.livenessWatchTimer) {
      clearInterval(this.livenessWatchTimer);
      this.livenessWatchTimer = null;
    }
    this.consecutiveLivenessFailures = 0;
    this.lastLivenessCheckAt = null;
  }

  private stopParentWatch() {
    if (this.parentWatchTimer) {
      clearInterval(this.parentWatchTimer);
      this.parentWatchTimer = null;
    }
  }

  private startLivenessWatch() {
    if (livenessWatchIntervalMs <= 0 || this.closing || this.livenessWatchTimer) return;
    this.livenessWatchTimer = setInterval(() => {
      void this.tickLivenessWatch();
    }, livenessWatchIntervalMs);
    this.livenessWatchTimer.unref?.();
  }

  private async tickLivenessWatch() {
    if (this.livenessWatchInFlight) return;
    const owned = this.owned;
    const now = Date.now();
    const elapsed = performance.now();
    const gap = this.lastLivenessCheckAt === null ? 0 : now - this.lastLivenessCheckAt;
    this.lastLivenessCheckAt = now;
    // A suspended Mac or stalled supervisor breaks a run of consecutive, observable misses.
    if (gap < 0 || gap > livenessWatchIntervalMs * 2 + livenessProbeTimeoutMs) {
      this.consecutiveLivenessFailures = 0;
    }
    if (
      !owned ||
      !this.canWatch(owned) ||
      (this.lastWatchdogRestartAt !== null && elapsed - this.lastWatchdogRestartAt < crashWindowMs) ||
      this.pruneCrashTimestamps(elapsed) >= maxAutoRestarts
    ) {
      this.consecutiveLivenessFailures = 0;
      return;
    }
    this.livenessWatchInFlight = true;
    try {
      const result = await probeHostLiveness(owned);
      if (result !== "timed_out" || !this.canWatch(owned)) {
        this.consecutiveLivenessFailures = 0;
        return;
      }
      this.consecutiveLivenessFailures += 1;
      process.stderr.write(
        `[ramulus-supervisor] Host ${owned.id} IPC liveness probe timed out (${this.consecutiveLivenessFailures}/${livenessFailureThreshold})\n`,
      );
      if (this.consecutiveLivenessFailures < livenessFailureThreshold) return;
      this.consecutiveLivenessFailures = 0;
      const confirmation = await probeHostLiveness(owned);
      if (confirmation !== "timed_out" || !this.canWatch(owned)) return;

      this.lastWatchdogRestartAt = performance.now();
      owned.watchdogRestartRequested = true;
      this.clearDeferredRestart();
      process.stderr.write(
        `[ramulus-supervisor] Host ${owned.id} (pid=${owned.child.pid ?? "?"}) missed consecutive IPC probes and a final check; requesting shutdown for auto-recovery.\n`,
      );
      requestShutdown(owned);
      await waitUntil(() => owned.ended, watchdogShutdownGraceMs);
      if (owned.ended || this.owned !== owned || this.closing || this.executing || this.journal.suppressed) return;
      try {
        process.stderr.write(
          `[ramulus-supervisor] Host ${owned.id} did not exit within ${watchdogShutdownGraceMs}ms; forcing exit for auto-recovery.\n`,
        );
        owned.child.kill("SIGKILL");
      } catch (error) {
        process.stderr.write(
          `[ramulus-supervisor] failed to terminate unresponsive Host ${owned.id}: ${error instanceof Error ? error.message : String(error)}\n`,
        );
      }
    } finally {
      this.livenessWatchInFlight = false;
    }
  }

  private canWatch(owned: ManagedProcess) {
    return (
      !this.closing &&
      !this.busy &&
      !this.executing &&
      !this.journal.suppressed &&
      this.owned === owned &&
      this.journal.managed?.id === owned.id &&
      owned.ready &&
      owned.supportsLiveness &&
      !owned.ended &&
      !owned.watchdogRestartRequested
    );
  }

  private pruneCrashTimestamps(now: number) {
    this.recentCrashTimestamps = this.recentCrashTimestamps.filter((ts) => now - ts < crashWindowMs);
    return this.recentCrashTimestamps.length;
  }

  private scheduleCrashAutoRestart(watchdog: boolean, expectedHostId: string) {
    if (maxAutoRestarts <= 0 || this.closing || this.journal.suppressed) return;
    const now = performance.now();
    this.pruneCrashTimestamps(now);
    this.recentCrashTimestamps.push(now);
    const attempt = this.recentCrashTimestamps.length;
    const reason = watchdog ? "managed Host exited after watchdog shutdown" : "managed Host exited unexpectedly";
    if (attempt > maxAutoRestarts) {
      process.stderr.write(
        `[ramulus-supervisor] ${reason}; auto-restart circuit breaker open after ${attempt} exits within ${Math.round(crashWindowMs / 1000)}s.\n`,
      );
      return;
    }
    const delayMs = Math.min(30_000, crashRetryBaseMs * 2 ** (attempt - 1));
    process.stderr.write(
      `[ramulus-supervisor] ${reason} (attempt ${attempt}/${maxAutoRestarts}); scheduling auto-restart in ${delayMs}ms.\n`,
    );
    this.clearCrashAutoRestart();
    const retry = () => {
      // A review may still be checking the old instance. Only an admitted operation supersedes recovery.
      if (this.busy && !this.executing && !this.closing && !this.journal.suppressed) {
        this.crashRestartTimer = setTimeout(retry, 100);
        this.crashRestartTimer.unref();
        return;
      }
      this.crashRestartTimer = null;
      void this.runCrashAutoRestart(attempt, watchdog, expectedHostId);
    };
    this.crashRestartTimer = setTimeout(retry, delayMs);
    this.crashRestartTimer.unref?.();
  }

  private async runCrashAutoRestart(attempt: number, watchdog: boolean, expectedHostId: string) {
    if (this.closing || this.busy || this.executing || this.owned || this.journal.suppressed) return;
    this.busy = true;
    try {
      const observation = await observe(this.config);
      if (this.closing || this.owned || this.journal.suppressed) {
        this.busy = false;
        return;
      }
      if (observation.kind !== "absent") {
        this.busy = false;
        return;
      }
      const build = candidateBuild(this.config);
      if (!build) {
        this.busy = false;
        return;
      }
      if (this.journal.managed?.pid && processExists(this.journal.managed.pid)) {
        this.busy = false;
        return;
      }
      this.journal.managed = null;
      this.journal.terminalState = null;
      this.persist();
      process.stderr.write(
        `[ramulus-supervisor] auto-restarting managed Host after ${watchdog ? "watchdog shutdown" : "unexpected exit"} (attempt ${attempt}/${maxAutoRestarts}).\n`,
      );
      this.admit("start", randomUUID(), build, { observation, build, observedAt: Date.now(), expectedHostId });
    } catch (error) {
      this.busy = false;
      process.stderr.write(
        `[ramulus-supervisor] crash auto-restart failed: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    }
  }

  private syncBuildWatch() {
    if (!this.autoUpgradeWatch || this.closing) {
      this.stopBuildWatch();
      return;
    }
    if (this.buildWatchTimer) return;
    this.buildWatchTimer = setInterval(() => {
      void this.tickBuildWatch();
    }, buildWatchIntervalMs);
    this.buildWatchTimer.unref?.();
  }

  private async tickBuildWatch() {
    if (
      this.buildWatchInFlight ||
      this.maintenance.pending ||
      !this.autoUpgradeWatch ||
      this.closing ||
      this.busy ||
      this.deferredRestart ||
      this.journal.suppressed
    ) {
      return;
    }
    const owned = this.owned;
    const managed = this.journal.managed;
    if (!owned?.ready || owned.ended || !managed || managed.id !== owned.id) return;
    this.buildWatchInFlight = true;
    try {
      const candidate = candidateBuild(this.config);
      if (!candidate) return;
      const currentSupervisorRev = fileRevision(this.startupSupervisorEntry);
      const hostOutdated = Boolean(managed.entryRevision && candidate.revision !== managed.entryRevision);
      const supervisorOutdated = Boolean(
        currentSupervisorRev &&
          this.startupSupervisorRevision &&
          currentSupervisorRev !== this.startupSupervisorRevision,
      );
      if (!hostOutdated && !supervisorOutdated) return;
      await this.deferRestart({
        reason: "build_outdated",
        trigger: "auto",
        ...(supervisorOutdated ? { handoffSupervisor: true } : {}),
      });
    } catch {
      // Transient filesystem or observation errors retry on the next watch tick.
    } finally {
      this.buildWatchInFlight = false;
    }
  }

  private startDeferPoll() {
    if (this.deferPollTimer) return;
    this.deferPollTimer = setInterval(() => {
      void this.tickDeferredRestart();
    }, deferPollIntervalMs);
    this.deferPollTimer.unref?.();
  }

  // Run the candidate's own read-only check before stopping a working service. Older
  // binaries without the command still perform their authoritative checks under lease.
  private async checkReplacement(build: LocalHostBuild, expectedHostId?: string, selected?: VerifiedBuild) {
    const reviewed = this.journal.managed;
    const current = () => candidateBuild({ ...this.config, entry: build.entry })?.revision === build.revision;
    if (!current()) throw new Error("The reviewed replacement entry changed");
    if (!selected && olderBuild(build.entry, reviewed?.version, !!this.config.desktopEntry))
      throw new Error("Refusing an older Host build");
    // A deferred update may have been staged hours ago. Verify the whole selected tree
    // before executing even the read-only database check.
    const verified = verifiedHostTarget(this.config, build, selected);
    const expectedVersion = verified?.version ?? (this.config.desktopEntry ? desktopVersion(build.entry) : undefined);
    if (!(await readFile(build.entry)).includes("--preflight-host-db")) {
      if (this.config.desktopEntry || selected) throw new ReleaseError("integrity");
      return;
    }
    const env = stripEphemeralDesktopEnv(sanitizeTempDirEnv(process.env));
    const runtime = this.resolveRuntimeNode(env);
    const options = {
      cwd: this.config.home,
      timeout: 15_000,
      maxBuffer: 32 * 1024,
      windowsHide: true,
      env: {
        ...env,
        ...(selected || this.config.desktopEntry ? buildEnv(build.entry) : {}),
        RAMULUS_HOME: this.config.home,
        RAMULUS_MANAGED_HOST_ID: expectedHostId ?? reviewed?.hostId,
        ELECTRON_RUN_AS_NODE: runtime.electronAsNode ? "1" : undefined,
      },
    };
    // A Host and supervisor are separate entry points. An older Electron must be able to
    // load both before we give up the working child or the service lease.
    const nextSupervisor = join(dirname(build.entry), "supervisor.mjs");
    const probeSupervisor =
      this.config.desktopEntry &&
      (nextSupervisor !== this.startupSupervisorEntry ||
        fileRevision(nextSupervisor) !== this.startupSupervisorRevision);
    const run = promisify(execFile);
    const [{ stdout }, supervisor] = await Promise.all([
      run(runtime.node, [build.entry, "--preflight-host-db"], options),
      probeSupervisor
        ? run(runtime.node, [nextSupervisor, "--preflight-desktop-host"], options)
            .then((result) => JSON.parse(result.stdout.trim()))
            .catch(() => null)
        : null,
    ]);
    if (
      probeSupervisor &&
      (supervisor?.desktopHostProtocol !== DESKTOP_HOST_PROTOCOL || supervisor.releaseVersion !== expectedVersion)
    )
      throw new ReleaseError("integrity");
    const check = JSON.parse(stdout.trim());
    if (
      !Number.isSafeInteger(check.version) ||
      !Number.isSafeInteger(check.target) ||
      check.version > check.target ||
      !current() ||
      this.journal.managed?.id !== reviewed?.id
    )
      throw new Error("The reviewed replacement or database changed during preflight");
    const metadata = {
      releaseVersion: check.releaseVersion as string | undefined,
      maintenanceProtocol: check.maintenanceProtocol as number | undefined,
      desktopHostProtocol: check.desktopHostProtocol as number | undefined,
    };
    if (expectedVersion && !compatibleTarget(this.config, metadata, expectedVersion))
      throw new ReleaseError("integrity");
    return metadata;
  }

  private async confirmIdle(
    owned: ManagedProcess,
    build: LocalHostBuild,
    trigger: RestartContext["trigger"],
    revision: string,
    schedule?: { id: string; version?: string | undefined },
  ) {
    try {
      const metadata = await this.checkReplacement(
        build,
        undefined,
        schedule ? this.deferredMeta?.selection?.active : undefined,
      );
      if (schedule?.version && !compatibleTarget(this.config, metadata, schedule.version))
        throw new Error("Reviewed replacement is incompatible");
    } catch (error) {
      if (trigger === "auto")
        this.recordAutoUpgradeFailure(revision, error instanceof Error ? error.message : String(error));
      throw error;
    }
    if (this.busy || this.closing || owned !== this.owned || owned.ended) return false;
    if (schedule && this.deferredRestart?.id !== schedule.id) return false;
    if (!schedule && this.maintenance.pending) return false;
    if (schedule && this.maintenance.pending) {
      if (this.deferredMeta?.selection) verifySwitch(this.config, this.deferredMeta.selection);
      const result = await this.maintenance.confirm(schedule.id, idleLimit);
      if (result === "denied" && this.deferredRestart?.id === schedule.id) {
        this.maintenance.drop(schedule.id, "authorization");
        this.clearDeferredRestart();
      }
      return result === "approved" && this.deferredRestart?.id === schedule.id;
    }
    if (owned.idleReservation) return reserveIdle(owned);
    const fresh = await observe(this.config);
    return fresh.kind === "connected" && fresh.instance.id === owned.id && isObservationIdle(fresh);
  }

  private async tickDeferredRestart() {
    if (this.deferPollInFlight || !this.deferredRestart || this.closing || this.busy) return;
    const scheduledId = this.deferredRestart.id;
    const owned = this.owned;
    if (!owned?.ready || owned.ended) {
      this.clearDeferredRestart();
      return;
    }
    this.deferPollInFlight = true;
    try {
      if (this.maintenance.pending && (await this.maintenance.confirm(scheduledId)) !== "approved") {
        if (this.deferredRestart?.id === scheduledId) {
          this.maintenance.drop(scheduledId, "authorization");
          this.clearDeferredRestart();
        }
        return;
      }
      const observation = await observe(this.config);
      if (this.deferredRestart?.id !== scheduledId || this.closing || this.busy || this.owned !== owned) return;
      if (observation.kind !== "connected" || observation.instance.id !== owned.id) {
        this.deferIdleStreak = 0;
        if (owned.ended) this.clearDeferredRestart();
        return;
      }
      const meta = this.deferredMeta;
      const targetEntry = meta?.handoff?.nextEntry ?? this.config.entry;
      const nextBuild = candidateBuild({ ...this.config, entry: targetEntry });
      if (isObservationIdle(observation)) {
        this.deferIdleStreak += 1;
        if (this.deferIdleStreak >= deferIdleTicks) {
          const scheduled = this.deferredRestart;
          if (!nextBuild) {
            if (this.maintenance.pending) this.clearDeferredRestart();
            return;
          }
          const nextSupervisorEntry = meta?.handoff?.nextSupervisorEntry ?? this.startupSupervisorEntry;
          const nextSupervisorRev = fileRevision(nextSupervisorEntry);
          const needsHandoff = Boolean(
            meta?.handoff ||
              safeRealpath(targetEntry) !== safeRealpath(this.config.entry) ||
              safeRealpath(nextSupervisorEntry) !== this.startupSupervisorEntry ||
              (nextSupervisorRev &&
                this.startupSupervisorRevision &&
                nextSupervisorRev !== this.startupSupervisorRevision),
          );
          const targetRevisionKey = computeUpgradeRevisionKey(nextBuild.revision, nextSupervisorRev);
          const trigger = meta?.trigger ?? "operator";
          if (meta && meta.targetRevisionKey !== targetRevisionKey) {
            this.clearDeferredRestart();
            return;
          }
          try {
            const idle = await this.confirmIdle(owned, nextBuild, trigger, targetRevisionKey, {
              id: scheduledId,
              version: meta?.maintenanceVersion,
            });
            if (
              !idle ||
              this.busy ||
              this.closing ||
              this.owned !== owned ||
              this.deferredRestart?.id !== scheduledId ||
              this.deferredMeta !== meta
            ) {
              this.deferIdleStreak = 0;
              return;
            }
          } catch (error) {
            if (this.deferredRestart?.id === scheduledId) {
              this.maintenance.preflightFailed(scheduledId, error);
              this.clearDeferredRestart();
              this.recordPreflightFailure(scheduledId, error);
            }
            return;
          }
          this.maintenance.admitted(scheduledId);
          this.clearDeferredRestart();
          if (trigger === "auto") {
            const guard = this.journal.autoUpgrade;
            if (
              guard?.dismissedRevision === targetRevisionKey ||
              guard?.failedRevision === targetRevisionKey ||
              guard?.attemptedRevision === targetRevisionKey
            ) {
              return;
            }
            this.recordAutoUpgradeAttempt(targetRevisionKey);
          }
          const handoffSpec: HandoffSpec | undefined = needsHandoff
            ? {
                nextEntry: safeRealpath(targetEntry),
                nextSupervisorEntry: safeRealpath(nextSupervisorEntry),
                ...(meta?.handoff?.nextBuiltinsDir ? { nextBuiltinsDir: meta.handoff.nextBuiltinsDir } : {}),
                ...(meta?.handoff?.nextBundledRuntimesDir
                  ? { nextBundledRuntimesDir: meta.handoff.nextBundledRuntimesDir }
                  : {}),
              }
            : undefined;
          this.busy = true;
          this.admit("restart", scheduled.id, nextBuild, undefined, {
            ...(meta?.selection ? { selection: meta.selection } : {}),
            reason: scheduled.reason,
            trigger,
            targetRevisionKey,
            ...(handoffSpec ? { handoff: handoffSpec } : {}),
          });
          return;
        }
      } else {
        this.deferIdleStreak = 0;
      }
      const { activeAgentSummaries: _prevSummaries, busyJobs: _prevBusyJobs, ...baseDeferred } = this.deferredRestart;
      this.deferredRestart = {
        ...baseDeferred,
        targetBuild: nextBuild ?? this.deferredRestart.targetBuild,
        activeAgents: observation.activeAgents,
        pendingAgents: observation.pendingAgents,
        ...((observation.busyJobs ?? 0) > 0 ? { busyJobs: observation.busyJobs } : {}),
        ...(observation.activeAgentSummaries ? { activeAgentSummaries: observation.activeAgentSummaries } : {}),
      };
    } catch {
      // Transient local observation errors do not drop the deferred restart; retry next tick.
      this.deferIdleStreak = 0;
    } finally {
      this.deferPollInFlight = false;
    }
  }

  private async readStatus(allowRecoverWhileBusy = false) {
    // Once shutdown has been requested, the child cannot confirm its own recovery progress.
    const observation: Observation = this.owned?.watchdogRestartRequested
      ? { kind: "unconfirmed", reason: "unreachable_timeout", message: "Waiting for the unresponsive Host to exit" }
      : await observe(this.config);
    this.recover(observation, allowRecoverWhileBusy);
    const owned = this.owned;
    const managed = owned?.ready && !owned.ended && this.journal.managed?.id === owned.id ? this.journal.managed : null;
    const status = serviceStatus(this.config, this.journal, observation, managed);
    if (owned?.watchdogRestartRequested && !owned.ended) {
      return { status: { ...status, state: "stopping" as const, actions: [] }, observation };
    }
    if (this.deferredRestart) {
      if (observation.kind === "connected" && managed && observation.instance.id === managed.id) {
        const targetEntry = this.deferredMeta?.handoff?.nextEntry ?? this.config.entry;
        const targetBuild =
          candidateBuild({ ...this.config, entry: targetEntry }) ??
          status.candidate ??
          this.deferredRestart.targetBuild;
        const { activeAgentSummaries: _prevSummaries, busyJobs: _prevBusyJobs, ...baseDeferred } = this.deferredRestart;
        this.deferredRestart = {
          ...baseDeferred,
          targetBuild,
          activeAgents: observation.activeAgents,
          pendingAgents: observation.pendingAgents,
          ...((observation.busyJobs ?? 0) > 0 ? { busyJobs: observation.busyJobs } : {}),
          ...(observation.activeAgentSummaries ? { activeAgentSummaries: observation.activeAgentSummaries } : {}),
        };
        status.deferredRestart = this.deferredRestart;
      } else if (
        managed &&
        (observation.kind === "absent" ||
          (observation.kind === "unconfirmed" && observation.reason === "unreachable_timeout"))
      ) {
        this.deferIdleStreak = 0;
        status.deferredRestart = this.deferredRestart;
      } else {
        this.clearDeferredRestart();
        status.deferredRestart = null;
      }
    } else {
      status.deferredRestart = null;
    }
    return { status, observation };
  }

  private async review(action: LocalHostAction) {
    const { status, observation } = await this.readStatus();
    if (!status.actions.includes(action))
      throw new Error("The requested action is unavailable for the observed instance");
    const now = Date.now();
    for (const [id, review] of this.reviews) if (review.expiresAt <= now) this.reviews.delete(id);
    if (this.reviews.size >= 64) throw new Error("Too many pending local Host reviews");
    const review: LocalHostReview = {
      id: randomUUID(),
      action,
      createdAt: now,
      expiresAt: now + reviewLife,
      target: status,
      impact: {
        activeAgents: observation.kind === "connected" ? observation.activeAgents : null,
        pendingAgents: observation.kind === "connected" ? observation.pendingAgents : null,
        busyJobs: observation.kind === "connected" ? (observation.busyJobs ?? 0) : null,
        ...(observation.kind === "connected" && observation.activeAgentSummaries
          ? { activeAgentSummaries: observation.activeAgentSummaries }
          : {}),
        coverage: "partial",
      },
    };
    this.reviews.set(review.id, review);
    return review;
  }

  private targetsMatch(review: LocalHostReview, status: LocalHostStatus) {
    const target = review.target;
    return (
      status.actions.includes(review.action) &&
      status.baseUrl === target.baseUrl &&
      status.state === target.state &&
      status.startup === target.startup &&
      status.instance?.id === target.instance?.id &&
      status.instance?.hostId === target.instance?.hostId &&
      status.instance?.version === target.instance?.version &&
      (review.action === "stop" ||
        (status.candidate?.entry === target.candidate?.entry &&
          status.candidate?.revision === target.candidate?.revision))
    );
  }

  private async apply(id: string) {
    const original = this.journal.operations[id];
    if (original) return original;
    if (this.maintenance.pending) throw new Error("A reviewed Host operation is in progress");
    if (this.busy || this.closing || this.owned?.watchdogRestartRequested) {
      throw new Error("Another local Host operation is in progress");
    }
    const review = this.reviews.get(id);
    if (!review || review.expiresAt <= Date.now()) throw new Error("Review expired. Review the current instance again");
    this.busy = true;
    try {
      if (review.action === "restart" && review.target.candidate) {
        try {
          await this.checkReplacement(review.target.candidate);
        } catch (error) {
          this.busy = false;
          return this.recordPreflightFailure(id, error);
        }
      }
      const { status, observation } = await this.readStatus(true);
      if (
        review.expiresAt <= Date.now() ||
        !this.targetsMatch(review, status) ||
        (observation.kind === "connected" &&
          (observation.activeAgents > (review.impact.activeAgents ?? 0) ||
            observation.pendingAgents > (review.impact.pendingAgents ?? 0) ||
            (observation.busyJobs ?? 0) > (review.impact.busyJobs ?? 0)))
      ) {
        throw new Error("The target or its observed activity changed. Review the operation again");
      }
      this.reviews.delete(id);
      this.clearDeferredRestart();
      this.clearCrashAutoRestart();
      if (review.action === "restart" && status.candidate) {
        const supRev = fileRevision(this.startupSupervisorEntry);
        this.clearAutoUpgradeGuard(computeUpgradeRevisionKey(status.candidate.revision, supRev));
      }
      const preflight: StartPreflight | undefined =
        review.action === "start" ? { observation, build: status.candidate, observedAt: status.observedAt } : undefined;
      return this.admit(review.action, id, status.candidate, preflight);
    } catch (error) {
      this.busy = false;
      throw error;
    }
  }

  private recordPreflightFailure(id: string, error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    const op: LocalHostOperation = {
      id,
      action: "restart",
      createdAt: Date.now(),
      updatedAt: Date.now(),
      settled: true,
      outcome: "failed",
      steps: [
        { action: "stop", state: "failed", instanceId: this.owned?.id ?? null, message, ...storageFailure(message) },
      ],
    };
    this.journal.operations[id] = op;
    this.journal.latest = id;
    this.maintenance.settled(op);
    this.persist();
    return op;
  }

  private async deferRestart(req: LocalHostDeferRestartRequest): Promise<LocalHostDeferRestartResult> {
    const reason = req.reason === "build_outdated" ? "build_outdated" : "operator";
    const trigger = req.trigger === "auto" ? "auto" : "operator";
    if (this.maintenance.pending || this.busy || this.closing || this.owned?.watchdogRestartRequested) {
      if (trigger === "auto") {
        const { status } = await this.readStatus();
        return { mode: "skipped", skipReason: "not_eligible", status, operation: null, deferred: null };
      }
      throw new Error("Another local Host operation is in progress");
    }
    const { status, observation } = await this.readStatus();
    if (this.maintenance.pending || (trigger === "auto" && this.journal.suppressed)) {
      return { mode: "skipped", skipReason: "not_eligible", status, operation: null, deferred: null };
    }
    const nextEntry = validateExistingPath(req.nextEntry, "file");
    const nextSupervisorEntry = validateExistingPath(req.nextSupervisorEntry, "file");
    const nextBuiltinsDir = validateExistingPath(req.nextBuiltinsDir, "dir");
    const nextBundledRuntimesDir = validateExistingPath(req.nextBundledRuntimesDir, "dir");
    const effectiveEntry = nextEntry ?? safeRealpath(this.config.entry);
    const effectiveSupervisorEntry = nextSupervisorEntry ?? this.startupSupervisorEntry;
    const targetBuild = candidateBuild({ ...this.config, entry: effectiveEntry });
    if (
      !status.actions.includes("restart") ||
      !targetBuild ||
      observation.kind !== "connected" ||
      olderBuild(effectiveEntry, status.instance?.version, !!this.config.desktopEntry) ||
      (this.config.desktopEntry && effectiveSupervisorEntry !== join(dirname(effectiveEntry), "supervisor.mjs"))
    ) {
      if (trigger === "auto") {
        return { mode: "skipped", skipReason: "not_eligible", status, operation: null, deferred: null };
      }
      throw new Error("Restart is unavailable for the observed local Host instance");
    }
    const targetSupervisorRev = fileRevision(effectiveSupervisorEntry);
    const supervisorChanged = Boolean(
      effectiveSupervisorEntry !== this.startupSupervisorEntry ||
        (targetSupervisorRev &&
          this.startupSupervisorRevision &&
          targetSupervisorRev !== this.startupSupervisorRevision),
    );
    const entryChanged = effectiveEntry !== safeRealpath(this.config.entry);
    const needsHandoff = Boolean(req.handoffSupervisor) || supervisorChanged || entryChanged;
    const hostChanged = Boolean(
      !status.instance?.entryRevision || status.instance.entryRevision !== targetBuild.revision,
    );
    const targetRevisionKey = computeUpgradeRevisionKey(targetBuild.revision, targetSupervisorRev);

    if (trigger === "auto") {
      if (!hostChanged && !needsHandoff) {
        return { mode: "skipped", skipReason: "up_to_date", status, operation: null, deferred: null };
      }
      const guard = this.journal.autoUpgrade;
      if (guard?.dismissedRevision === targetRevisionKey) {
        return { mode: "skipped", skipReason: "dismissed", status, operation: null, deferred: null };
      }
      if (guard?.failedRevision === targetRevisionKey) {
        return { mode: "skipped", skipReason: "previous_failure", status, operation: null, deferred: null };
      }
      if (guard?.attemptedRevision === targetRevisionKey) {
        return { mode: "skipped", skipReason: "already_attempted", status, operation: null, deferred: null };
      }
    } else {
      this.clearAutoUpgradeGuard(targetRevisionKey);
    }

    const handoffSpec: HandoffSpec | undefined = needsHandoff
      ? {
          nextEntry: effectiveEntry,
          nextSupervisorEntry: effectiveSupervisorEntry,
          ...(nextBuiltinsDir ? { nextBuiltinsDir } : {}),
          ...(nextBundledRuntimesDir ? { nextBundledRuntimesDir } : {}),
        }
      : undefined;

    const owned = this.owned;
    const previous = this.deferredMeta;
    if (!owned || owned.id !== observation.instance.id || this.busy || this.closing)
      throw new Error("Host changed during review");
    let confirmed = false;
    if (isObservationIdle(observation)) {
      try {
        confirmed = await this.confirmIdle(owned, targetBuild, trigger, targetRevisionKey);
      } catch (error) {
        const operation = this.recordPreflightFailure(randomUUID(), error);
        return { mode: "immediate", status: { ...status, operation }, operation, deferred: null };
      }
      if (
        this.maintenance.pending ||
        this.busy ||
        this.closing ||
        this.owned !== owned ||
        this.deferredMeta !== previous
      )
        throw new Error("Host changed during review");
    }
    if (confirmed) {
      this.clearDeferredRestart();
      this.clearCrashAutoRestart();
      if (trigger === "auto") this.recordAutoUpgradeAttempt(targetRevisionKey);
      this.busy = true;
      const op = this.admit("restart", randomUUID(), targetBuild, undefined, {
        reason,
        trigger,
        targetRevisionKey,
        ...(handoffSpec ? { handoff: handoffSpec } : {}),
      });
      return {
        mode: "immediate",
        status: { ...status, state: "stopping", operation: op, deferredRestart: null },
        operation: op,
        deferred: null,
      };
    }

    const existing = this.deferredRestart;
    const effectiveTrigger: "auto" | "operator" =
      this.deferredMeta?.trigger === "operator" || trigger === "operator" ? "operator" : "auto";
    const effectiveReason: "build_outdated" | "operator" =
      existing?.reason === "build_outdated" || reason === "build_outdated" ? "build_outdated" : "operator";
    const deferred: LocalHostDeferredRestart = {
      id: existing?.id ?? randomUUID(),
      requestedAt: existing?.requestedAt ?? Date.now(),
      reason: effectiveReason,
      trigger: effectiveTrigger,
      targetBuild,
      activeAgents: observation.activeAgents,
      pendingAgents: observation.pendingAgents,
      ...((observation.busyJobs ?? 0) > 0 ? { busyJobs: observation.busyJobs } : {}),
      ...(observation.activeAgentSummaries ? { activeAgentSummaries: observation.activeAgentSummaries } : {}),
      ...(needsHandoff ? { handoffSupervisor: true } : {}),
    };
    this.deferredRestart = deferred;
    this.deferredMeta = {
      reason: effectiveReason,
      trigger: effectiveTrigger,
      targetRevisionKey,
      ...(handoffSpec ? { handoff: handoffSpec } : {}),
    };
    this.deferIdleStreak = 0;
    this.startDeferPoll();
    return {
      mode: "deferred",
      status: { ...status, deferredRestart: deferred },
      operation: null,
      deferred,
    };
  }

  private async cancelDeferredRestart(): Promise<LocalHostStatus> {
    if (this.deferredRestart?.reason === "build_outdated" && this.deferredMeta?.targetRevisionKey) {
      const prev = this.autoUpgradeState();
      this.journal.autoUpgrade = {
        ...prev,
        dismissedRevision: this.deferredMeta.targetRevisionKey,
        updatedAt: Date.now(),
      };
      this.persist();
    }
    this.clearDeferredRestart(true);
    return (await this.readStatus()).status;
  }

  private async bootstrap(operationId?: string) {
    if (operationId) {
      const existing = this.journal.operations[operationId];
      if (existing) return existing;
    }
    if (
      this.busy ||
      this.closing ||
      this.journal.suppressed ||
      this.crashRestartTimer ||
      this.owned?.watchdogRestartRequested
    ) {
      return null;
    }
    this.recover();
    this.busy = true;
    try {
      const { status, observation } = await this.readStatus(true);
      if (status.state !== "cleanup_failed" && status.actions.includes("start")) {
        return this.admit("start", operationId ?? randomUUID(), status.candidate, {
          observation,
          build: status.candidate,
          observedAt: status.observedAt,
        });
      }
      this.busy = false;
      return null;
    } catch (error) {
      this.busy = false;
      throw error;
    }
  }

  private admit(
    action: LocalHostAction,
    id: string,
    build: LocalHostBuild | null,
    preflight?: StartPreflight,
    restartCtx?: RestartContext,
  ) {
    const now = Date.now();
    const op: LocalHostOperation = {
      id,
      action,
      createdAt: now,
      updatedAt: now,
      outcome: "pending",
      settled: false,
      steps: actionSteps(action),
    };
    this.journal.operations[id] = op;
    this.journal.latest = id;
    if (action !== "start") this.journal.suppressed = true;
    this.persist();
    this.executing = true;
    void this.execute(op, build, preflight, restartCtx);
    return op;
  }

  private async execute(
    op: LocalHostOperation,
    build: LocalHostBuild | null,
    preflight?: StartPreflight,
    restartCtx?: RestartContext,
  ) {
    let index = 0;
    const expectedHostId = op.action === "restart" ? this.journal.managed?.hostId : preflight?.expectedHostId;
    try {
      if (op.action !== "start") {
        if (!(await this.stop(op))) {
          if (restartCtx?.trigger === "auto") {
            this.recordAutoUpgradeFailure(
              restartCtx.targetRevisionKey,
              op.steps[0]?.message ?? "Previous Host did not close cleanly",
            );
          }
          return;
        }
        if (op.action === "stop") {
          this.settle(op, "complete");
          return;
        }
        if (restartCtx?.handoff && build) {
          await this.performSupervisorHandoff(op, build, expectedHostId, restartCtx);
          return;
        }
        // Stop succeeded and we are actively attempting to start the replacement; clear the
        // stop-boundary suppression flag so a failed replacement start never strands the Host
        // permanently marked as operator-stopped.
        if (this.journal.suppressed) {
          this.journal.suppressed = false;
          this.persist();
        }
        index = 1;
      }
      await this.start(op, index, build, expectedHostId, op.action === "start" ? preflight : undefined, restartCtx);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const stillOwned = !!this.owned && !this.owned.ended;
      try {
        this.step(op, index, { state: stillOwned ? "unresolved" : "failed", message, ...storageFailure(message) });
        this.settle(op, stillOwned ? "unknown" : "failed");
        if (restartCtx?.trigger === "auto") {
          this.recordAutoUpgradeFailure(restartCtx.targetRevisionKey, message);
        }
      } catch (persistError) {
        process.stderr.write(
          `[ramulus-supervisor] failed to record operation failure (${message}): ${persistError instanceof Error ? persistError.message : String(persistError)}\n`,
        );
      }
    } finally {
      this.executing = false;
      this.busy = false;
    }
  }

  private async performSupervisorHandoff(
    op: LocalHostOperation,
    build: LocalHostBuild,
    expectedHostId: string | undefined,
    restartCtx: RestartContext,
  ): Promise<void> {
    const handoff = restartCtx.handoff;
    if (!handoff) return;
    const handoffRecord: JournalHandoff = {
      operationId: op.id,
      targetBuild: build,
      ...(restartCtx.selection ? { selection: restartCtx.selection } : {}),
      ...(expectedHostId ? { expectedHostId } : {}),
      reason: restartCtx.reason,
      trigger: restartCtx.trigger,
      targetRevisionKey: restartCtx.targetRevisionKey,
      requestedAt: Date.now(),
    };
    if (handoffRecord.selection || this.config.desktopEntry) {
      // Draining the old child can take time. Recheck before the new supervisor itself executes.
      try {
        if (
          handoff.nextEntry !== build.entry ||
          handoff.nextSupervisorEntry !== join(dirname(build.entry), "supervisor.mjs")
        )
          throw new Error("Unexpected Host supervisor entry");
        verifiedHostTarget(this.config, build, handoffRecord.selection?.active);
      } catch (error) {
        if (await this.restoreAfterFailedStart(handoffRecord, op)) return;
        throw error;
      }
    }
    this.journal.handoff = handoffRecord;
    this.journal.suppressed = false;
    this.persist();

    this.closing = true;
    this.stopBuildWatch();
    this.stopLivenessWatch();
    this.stopParentWatch();
    this.clearDeferredRestart();
    this.clearCrashAutoRestart();
    rmSync(discoveryPath(this.config.home), { force: true, maxRetries: 5, retryDelay: 20 });
    const activeServer = this.server;
    this.server = null;
    if (activeServer) {
      await new Promise<void>((resolveClose) => {
        activeServer.close(() => resolveClose());
        activeServer.closeAllConnections?.();
      });
    }
    // Release the supervisor SQLite lease before spawning the replacement so it acquires immediately.
    this.releaseLease();

    const baseEnv = stripEphemeralDesktopEnv(sanitizeTempDirEnv(process.env));
    const runtime = this.resolveRuntimeNode(baseEnv);
    const bundle = this.config.desktopEntry && desktopBundle(handoff.nextEntry);
    const nextConfig: ServiceConfig = {
      ...this.config,
      ...(bundle ? { desktopEntry: bundle } : {}),
      node: runtime.node,
      electronAsNode: runtime.electronAsNode,
      entry: handoff.nextEntry,
      autoUpgradeWatch: this.autoUpgradeWatch,
      autoBootstrap: true,
    };
    const supervisorLogPath = join(serviceDir(this.config.home), "supervisor.log");
    rotateLogFileIfOversized(supervisorLogPath);
    const log = openSync(supervisorLogPath, "a", 0o600);
    let spawned = false;
    try {
      const child = spawn(runtime.node, [handoff.nextSupervisorEntry, JSON.stringify(nextConfig)], {
        detached: true,
        windowsHide: true,
        stdio: ["ignore", log, log],
        env: {
          ...baseEnv,
          RAMULUS_SKIP_SHELL_ENV: "1",
          ...(restartCtx.selection || nextConfig.desktopEntry ? buildEnv(build.entry) : {}),
          ...(handoff.nextBuiltinsDir ? { RAMULUS_BUILTINS_DIR: handoff.nextBuiltinsDir } : {}),
          ...(handoff.nextBundledRuntimesDir ? { RAMULUS_BUNDLED_RUNTIMES_DIR: handoff.nextBundledRuntimesDir } : {}),
          ELECTRON_RUN_AS_NODE: runtime.electronAsNode ? "1" : undefined,
        },
      });
      child.unref();
      spawned = true;
    } catch (error) {
      process.stderr.write(
        `[ramulus-supervisor] handoff spawn failed: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    } finally {
      closeSync(log);
    }
    process.exit(spawned ? 0 : 1);
  }

  private async resumeHandoff(handoff: JournalHandoff, op: LocalHostOperation): Promise<void> {
    this.journal.handoff = null;
    this.persist();
    this.busy = true;
    this.executing = true;
    const restartCtx: RestartContext = {
      ...(handoff.selection ? { selection: handoff.selection } : {}),
      reason: handoff.reason,
      trigger: handoff.trigger,
      targetRevisionKey: handoff.targetRevisionKey,
    };
    try {
      await this.start(op, 1, handoff.targetBuild, handoff.expectedHostId, undefined, restartCtx);
    } catch (error) {
      if (await this.restoreAfterFailedStart(handoff, op)) return;
      const message = error instanceof Error ? error.message : String(error);
      const stillOwned = !!this.owned && !this.owned.ended;
      try {
        this.step(op, 1, { state: stillOwned ? "unresolved" : "failed", message });
        this.settle(op, stillOwned ? "unknown" : "failed");
        if (handoff.trigger === "auto") {
          this.recordAutoUpgradeFailure(handoff.targetRevisionKey, message);
        }
      } catch (persistError) {
        process.stderr.write(
          `[ramulus-supervisor] failed to record handoff failure (${message}): ${persistError instanceof Error ? persistError.message : String(persistError)}\n`,
        );
      }
    } finally {
      this.executing = false;
      this.busy = false;
    }
  }

  // A failed launch may already have migrated the database. Only the old executable can
  // attest its own compatibility. Never replace a database or retry an ambiguous shutdown.
  private async restoreAfterFailedStart(handoff: JournalHandoff, op: LocalHostOperation) {
    const selection = handoff.selection;
    if (
      !selection ||
      selection.restoring ||
      !handoff.expectedHostId ||
      this.owned ||
      this.journal.managed ||
      op.outcome !== "pending" ||
      op.steps[0]?.state !== "closed"
    )
      return false;
    try {
      const active = selection.previous;
      const check = await this.checkReplacement(active.build, handoff.expectedHostId, active);
      if (!compatibleTarget(this.config, check, active.version) || (await observe(this.config)).kind !== "absent")
        return false;
      this.step(op, 1, { state: "not_requested", instanceId: null, message: "Restoring the previous compatible Host" });
      await this.performSupervisorHandoff(op, active.build, handoff.expectedHostId, {
        reason: "operator",
        trigger: "operator",
        targetRevisionKey: computeUpgradeRevisionKey(active.build.revision, active.supervisorRevision),
        selection: { active, previous: selection.active, restoring: true },
        handoff: {
          nextEntry: active.build.entry,
          nextSupervisorEntry: join(dirname(active.build.entry), "supervisor.mjs"),
        },
      });
      return true;
    } catch {
      return false;
    }
  }

  private async stop(op: LocalHostOperation): Promise<boolean> {
    const owned = this.owned;
    const instance = this.journal.managed;
    if (!owned || !instance || instance.id !== owned.id) {
      this.step(op, 0, {
        state: "unresolved",
        message: "The reviewed process is no longer under supervisor ownership",
      });
      this.settle(op, "unknown");
      return false;
    }
    this.step(op, 0, { instanceId: owned.id, state: "stopping" });
    requestShutdown(owned);
    const stopStartedAt = Date.now();
    const stopDeadline = stopStartedAt + stopTimeout;
    const sigtermEscalationAt = stopStartedAt + Math.floor(stopTimeout / 2);
    let sigtermSent = false;
    let cleanClosureObservedAt: number | null = null;
    while (!owned.ended && Date.now() < stopDeadline) {
      if (cleanClosureObservedAt === null && this.closure(instance)?.clean) {
        cleanClosureObservedAt = Date.now();
      }
      if (cleanClosureObservedAt === null && !sigtermSent && Date.now() >= sigtermEscalationAt) {
        sigtermSent = true;
        if (process.platform === "win32") {
          // On Windows, child.kill("SIGTERM") calls TerminateProcess (hard kill) and would abort clean Host shutdown
          // halfway through stopTimeout; re-send the IPC shutdown request instead so the full cleanup deadline applies.
          requestShutdown(owned);
        } else {
          try {
            owned.child.kill("SIGTERM");
          } catch {
            // Process exited concurrently.
          }
        }
      }
      if (cleanClosureObservedAt !== null && Date.now() - cleanClosureObservedAt >= cleanClosureExitGraceMs) {
        // Host already closed its HTTP listener, DB, Agent sessions, lease and durably recorded clean=true,
        // but Node's process.exit() can stall in libuv threadpool cleanup if a background OS open() is blocked.
        owned.killedAfterCleanClosure = true;
        try {
          owned.child.kill("SIGKILL");
        } catch {
          // Process exited concurrently before SIGKILL was delivered.
        }
        await waitUntil(() => owned.ended, 2_000);
        break;
      }
      await delay(40);
    }
    if (!owned.ended) {
      this.step(op, 0, { state: "unresolved", message: "Waiting for the original process and its resources to exit" });
      this.settle(op, "unknown");
      return false;
    }
    const clean = this.finalizeExit(owned);
    this.step(op, 0, {
      state: clean ? "closed" : "unresolved",
      message: clean
        ? "The original process and its tracked resources exited"
        : "Resource cleanup could not be confirmed",
    });
    if (!clean) this.settle(op, "unknown");
    return clean;
  }

  private async start(
    op: LocalHostOperation,
    index: number,
    build: LocalHostBuild | null,
    expectedHostId: string | undefined,
    preflight?: StartPreflight,
    restartCtx?: RestartContext,
  ) {
    const freshPreflight =
      preflight && Date.now() - preflight.observedAt < preflightReuseWindowMs ? preflight : undefined;
    const observation = freshPreflight ? freshPreflight.observation : await observe(this.config);
    if (observation.kind !== "absent") throw new Error("The reviewed listen address is no longer free");
    const currentBuild = freshPreflight ? freshPreflight.build : candidateBuild(this.config);
    if (!build || build.entry !== currentBuild?.entry || build.revision !== currentBuild.revision)
      throw new Error("The reviewed replacement entry changed");
    const selection = restartCtx?.selection;
    const verified = verifiedHostTarget(this.config, build, selection?.active);
    const version = verified?.version ?? (this.config.desktopEntry ? desktopVersion(build.entry) : undefined);
    const id = randomUUID();
    this.step(op, index, { instanceId: id, state: "starting" });
    const owned = this.launch(id, build, expectedHostId);
    let instance = await this.waitReady(owned, build.revision, op, index);
    if (!instance && !owned.ended && owned.ready) {
      const lastChance = await observe(this.config);
      if (!owned.ended && lastChance.kind === "connected" && lastChance.instance.id === owned.id) {
        instance = {
          ...lastChance.instance,
          pid: owned.child.pid ?? null,
          startedAt: owned.startedAt,
          managed: true,
          entryRevision: build.revision,
        };
      }
    }
    if (!instance) {
      if (
        owned.ended &&
        !owned.ready &&
        !this.closure({
          id,
          pid: owned.child.pid ?? null,
          hostId: "",
          version: "",
          startedAt: null,
          managed: true,
        })
      ) {
        this.owned = null;
        this.journal.managed = null;
        throw new Error(
          owned.error?.message ??
            extractStartupFailure(owned.logPath, owned.logOffset) ??
            "Host exited before readiness. See the managed Host log",
        );
      }
      requestShutdown(owned);
      await waitUntil(() => owned.ended, stopTimeout);
      if (owned.ended && this.finalizeExit(owned)) {
        throw new Error("The replacement Host exited before it was confirmed ready");
      }
      this.step(op, index, { state: "unresolved", message: "The replacement could not be confirmed ready" });
      this.settle(op, "unknown");
      if (restartCtx?.trigger === "auto") {
        this.recordAutoUpgradeFailure(restartCtx.targetRevisionKey, "The replacement could not be confirmed ready");
      }
      return;
    }
    if (
      (expectedHostId !== undefined && instance.hostId !== expectedHostId) ||
      (version && instance.version !== version)
    ) {
      requestShutdown(owned);
      await waitUntil(() => owned.ended, stopTimeout);
      const clean = owned.ended && this.finalizeExit(owned);
      if (selection && clean) throw new Error("The replacement reported a different Host identity or version");
      this.step(op, index, {
        state: clean ? "failed" : "unresolved",
        message: "The replacement reported a different Host identity",
      });
      this.settle(op, clean ? "failed" : "unknown");
      if (restartCtx?.trigger === "auto") {
        this.recordAutoUpgradeFailure(
          restartCtx.targetRevisionKey,
          "The replacement reported a different Host identity",
        );
      }
      return;
    }
    this.journal.managed = instance;
    this.journal.suppressed = false;
    if (restartCtx?.trigger === "auto") {
      this.activeAutoUpgradeKey = restartCtx.targetRevisionKey;
      this.activeAutoUpgradeStartedAt = owned.startedAt;
    } else {
      this.activeAutoUpgradeKey = null;
      this.activeAutoUpgradeStartedAt = null;
    }
    this.step(op, index, { state: "ready", message: `Authenticated Host ${instance.version}` });
    if (selection?.restoring) {
      const record = this.journal.maintenance?.find((item) => item.id === op.id);
      if (record) record.failure = "restored";
      this.settle(op, "failed");
      return;
    }
    // The prior Host ran the pre-migration schema. Preserve its identity in the receipt, but do
    // not offer a rollback that would necessarily fail its read-only database check.
    if (selection) saveSelection(this.config, selection.active, selection.previous, (owned.migration?.total ?? 0) > 0);
    else confirmBundledUpgrade(this.config, instance.version);
    this.settle(op, "complete");
  }

  private launch(id: string, build: LocalHostBuild, expectedHostId: string | undefined): ManagedProcess {
    const url = new URL(this.config.baseUrl);
    const hostname = url.hostname === "[::1]" ? "::1" : url.hostname;
    const requested = process.env.RAMULUS_HOST_LISTEN?.trim();
    const listen =
      requested === undefined || (hostname === "127.0.0.1" && requested === "localhost") ? hostname : requested;
    const wildcard = hostname === "::1" ? "::" : "0.0.0.0";
    if (listen !== hostname && listen !== wildcard) {
      throw new Error(`Managed Host must listen on ${hostname} or ${wildcard} to keep its local control connection`);
    }
    const logPath = join(serviceDir(this.config.home), "host.log");
    rotateLogFileIfOversized(logPath);
    let logOffset = 0;
    try {
      logOffset = statSync(logPath).size;
    } catch {
      logOffset = 0;
    }
    const log = openSync(logPath, "a", 0o600);
    const baseEnv = stripEphemeralDesktopEnv(sanitizeTempDirEnv(process.env));
    const runtime = this.resolveRuntimeNode(baseEnv);
    const skipShellEnv =
      baseEnv.RAMULUS_SKIP_SHELL_ENV !== "0" && (baseEnv.RAMULUS_SKIP_SHELL_ENV === "1" || Boolean(baseEnv.PATH));
    try {
      const child = spawn(runtime.node, [build.entry, "--listen", listen, "--port", url.port || "80"], {
        cwd: this.config.home,
        // On Windows, detached:false assigns the child to libuv's KILL_ON_JOB_CLOSE job object, so an unexpected
        // supervisor crash or SIGKILL hard-kills the Host before it can handle IPC disconnect and record clean closure.
        ...(process.platform === "win32" ? { detached: true } : {}),
        windowsHide: true,
        stdio: ["ignore", log, log, "ipc"],
        env: {
          ...baseEnv,
          ...(skipShellEnv ? { RAMULUS_SKIP_SHELL_ENV: "1" } : {}),
          RAMULUS_HOME: this.config.home,
          RAMULUS_MANAGED_INSTANCE_ID: id,
          RAMULUS_MANAGED_MAINTENANCE: "1",
          RAMULUS_MANAGED_HOST_ID: expectedHostId,
          ELECTRON_RUN_AS_NODE: runtime.electronAsNode ? "1" : undefined,
        },
      });
      const owned: ManagedProcess = {
        child,
        id,
        startedAt: Date.now(),
        ended: false,
        ready: false,
        supportsLiveness: false,
        watchdogRestartRequested: false,
        migrationStatus: null,
        logPath,
        logOffset,
      };
      this.owned = owned;
      this.consecutiveLivenessFailures = 0;
      this.journal.managed = {
        id,
        pid: child.pid ?? null,
        startedAt: owned.startedAt,
        managed: true,
        hostId: "",
        version: "",
        entryRevision: build.revision,
      };
      this.journal.terminalState = null;
      this.persist();
      child.once("error", (error) => {
        owned.error = error;
        if (child.pid === undefined) owned.ended = true;
      });
      child.on(
        "message",
        (
          message: {
            type?: unknown;
            instanceId?: unknown;
            livenessVersion?: unknown;
            phase?: unknown;
            fromVersion?: unknown;
            toVersion?: unknown;
            idleReservation?: unknown;
            currentVersion?: unknown;
            stepName?: unknown;
          } | null,
        ) => {
          if (message?.type === "maintenance.request" && message.instanceId === owned.id) {
            this.handleMaintenance(owned, message as MaintenanceRequest);
            return;
          }
          if (message?.type === "ready" && message.instanceId === owned.id) {
            owned.ready = true;
            owned.idleReservation = message.idleReservation === true;
            owned.supportsLiveness = message.livenessVersion === MANAGED_HOST_LIVENESS_VERSION;
            return;
          }
          if (message?.type === "migrating" && message.instanceId === owned.id) {
            const fromVersion = typeof message.fromVersion === "number" ? message.fromVersion : null;
            const toVersion = typeof message.toVersion === "number" ? message.toVersion : null;
            const currentVersion = typeof message.currentVersion === "number" ? message.currentVersion : null;
            const stepName =
              typeof message.stepName === "string" && message.stepName.trim() ? message.stepName.trim() : null;
            const phase = message.phase;
            if (
              !owned.ready &&
              !owned.ended &&
              this.owned === owned &&
              fromVersion !== null &&
              toVersion !== null &&
              currentVersion !== null &&
              (phase === "backup" ||
                phase === "step" ||
                phase === "committed" ||
                phase === "verifying" ||
                phase === "done")
            ) {
              const completed = Math.max(0, currentVersion - fromVersion - (phase === "step" ? 1 : 0));
              if (owned.migration?.completed !== completed || owned.migration.phase !== phase)
                owned.lastProgressAt = Date.now();
              owned.migration = { phase, completed, total: toVersion - fromVersion };
            }
            if (message.phase === "committed") {
              owned.migrationStatus = `Database committed through v${currentVersion}`;
            } else if (message.phase === "verifying") {
              owned.migrationStatus = "Verifying database";
            } else if (message.phase === "backup") {
              owned.migrationStatus =
                fromVersion !== null && toVersion !== null
                  ? `Backing up database before migrating v${fromVersion} -> v${toVersion}`
                  : "Backing up database before migration";
            } else if (message.phase === "step") {
              owned.migrationStatus =
                currentVersion !== null && toVersion !== null
                  ? `Migrating database v${currentVersion}/${toVersion}${stepName ? ` (${stepName})` : ""}`
                  : "Migrating database";
            } else if (message.phase === "done") {
              owned.migrationStatus =
                toVersion !== null ? `Database migrated to v${toVersion}` : "Database migration complete";
            } else {
              owned.migrationStatus = "Migrating database";
            }
          }
        },
      );
      child.once("exit", () => {
        owned.ended = true;
        const wasOwned = this.owned === owned;
        const wasReady = owned.ready;
        const uptimeMs = Date.now() - owned.startedAt;
        if (wasOwned) {
          this.consecutiveLivenessFailures = 0;
          this.clearDeferredRestart();
        }
        let earlyAutoUpgradeCrash = false;
        if (
          !this.executing &&
          !this.closing &&
          wasOwned &&
          this.activeAutoUpgradeKey &&
          this.activeAutoUpgradeStartedAt
        ) {
          if (uptimeMs < healthyUptimeThresholdMs) {
            earlyAutoUpgradeCrash = true;
            const failedKey = this.activeAutoUpgradeKey;
            this.activeAutoUpgradeKey = null;
            this.activeAutoUpgradeStartedAt = null;
            try {
              this.recordAutoUpgradeFailure(failedKey, "Upgraded Host exited shortly after startup");
            } catch (error) {
              process.stderr.write(
                `[ramulus-supervisor] failed to record auto-upgrade failure: ${error instanceof Error ? error.message : String(error)}\n`,
              );
            }
          } else {
            this.activeAutoUpgradeKey = null;
            this.activeAutoUpgradeStartedAt = null;
          }
        }
        if (!this.executing && wasOwned) {
          const expectedHostId = this.journal.managed?.hostId;
          const clean = this.finishLateExit(owned);
          if (
            !this.closing &&
            !earlyAutoUpgradeCrash &&
            wasReady &&
            expectedHostId &&
            (!clean || owned.watchdogRestartRequested)
          ) {
            this.scheduleCrashAutoRestart(owned.watchdogRestartRequested, expectedHostId);
          }
        }
      });
      return owned;
    } finally {
      closeSync(log);
    }
  }

  private async waitReady(owned: ManagedProcess, entryRevision: string, op: LocalHostOperation, index: number) {
    let lastMigrationStatus: string | null = null;
    while (!owned.ended) {
      const timeout = owned.migrationStatus ? Math.max(startTimeout, migrationStartTimeout) : startTimeout;
      if (Date.now() >= (owned.lastProgressAt ?? owned.startedAt) + timeout) break;
      if (owned.migrationStatus && owned.migrationStatus !== lastMigrationStatus) {
        lastMigrationStatus = owned.migrationStatus;
        this.step(op, index, {
          message: owned.migrationStatus,
          ...(owned.migration ? { migration: owned.migration } : {}),
        });
      }
      if (owned.ready) {
        const observation = await observe(this.config);
        if (!owned.ended && observation.kind === "connected" && observation.instance.id === owned.id) {
          return {
            ...observation.instance,
            pid: owned.child.pid ?? null,
            startedAt: owned.startedAt,
            managed: true,
            entryRevision,
          };
        }
      }
      await delay(80);
    }
    return null;
  }

  private finalizeExit(owned: ManagedProcess): boolean {
    const instance = this.journal.managed;
    if (!instance || instance.id !== owned.id || !owned.ended) return false;
    const clean =
      !!this.closure(instance)?.clean && (owned.child.exitCode === 0 || owned.killedAfterCleanClosure === true);
    this.owned = null;
    this.journal.terminalState = clean ? "closed" : "cleanup_failed";
    if (clean) this.journal.managed = null;
    this.persist();
    return clean;
  }

  private finishLateExit(owned: ManagedProcess): boolean {
    let clean = false;
    try {
      clean = this.finalizeExit(owned);
    } catch (error) {
      process.stderr.write(
        `[ramulus-supervisor] failed to finalize late Host exit: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      return false;
    }
    const original = this.latest();
    if (!clean || !original || original.settled) return clean;
    const index = original.steps.findIndex((step) => step.instanceId === owned.id);
    const step = original.steps[index];
    try {
      if (step)
        this.step(original, index, {
          state: step.action === "stop" ? "closed" : "failed",
          message: "The original instance exited after closing its tracked resources",
        });
      this.settle(original, original.action === "stop" ? "complete" : "failed");
    } catch (error) {
      this.safePersist(`late-exit:${error instanceof Error ? error.message : String(error)}`);
    }
    return clean;
  }

  private async shutdown(opts?: { forceKillChild?: boolean }) {
    if (this.closing) return;
    this.closing = true;
    this.stopBuildWatch();
    this.stopLivenessWatch();
    this.stopParentWatch();
    this.clearDeferredRestart();
    this.clearCrashAutoRestart();
    const activeServer = this.server;
    this.server = null;
    if (activeServer) {
      activeServer.close();
      activeServer.closeIdleConnections?.();
    }
    const owned = this.owned;
    if (owned && !owned.ended) {
      requestShutdown(owned);
      if (opts?.forceKillChild) {
        try {
          owned.child.kill("SIGTERM");
        } catch {
          // Child already exited.
        }
        await waitUntil(() => owned.ended, 1_500);
        if (!owned.ended) {
          try {
            owned.child.kill("SIGKILL");
          } catch {
            // Child already exited.
          }
          await waitUntil(() => owned.ended, 500);
        }
      } else {
        await waitUntil(() => owned.ended, stopTimeout);
      }
    }
    this.releaseLease();
    process.exit(owned && !owned.ended ? 1 : 0);
  }

  async listen() {
    const pendingHandoff = this.journal.handoff ?? null;
    const latestOp = this.latest();
    const canResumeHandoff = Boolean(
      this.config.autoBootstrap &&
        pendingHandoff &&
        Date.now() - pendingHandoff.requestedAt < handoffFreshnessMs &&
        latestOp &&
        latestOp.id === pendingHandoff.operationId &&
        latestOp.action === "restart" &&
        !latestOp.settled &&
        latestOp.steps[0]?.state === "closed" &&
        latestOp.steps[1]?.state === "not_requested" &&
        !this.journal.managed,
    );
    if (!canResumeHandoff) {
      if (this.journal.handoff) {
        this.journal.handoff = null;
        this.persist();
      }
      this.recover();
    }
    const server = createServer({ requestTimeout: 2500, headersTimeout: 2500 }, (request, response) => {
      const expected = Buffer.from(`Bearer ${this.token}`);
      const received = Buffer.from(request.headers.authorization ?? "");
      if (received.length !== expected.length || !timingSafeEqual(received, expected)) {
        send(response, 401, { error: "Local Host control authentication failed" });
        return;
      }
      void this.handle(request, response).catch((error: unknown) => {
        send(response, 409, { error: error instanceof Error ? error.message : "Local Host operation failed" });
      });
    });
    this.server = server;
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    server.on("error", (error) => {
      process.stderr.write(
        `[ramulus-supervisor] control server error: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Local Host supervisor did not bind loopback");
    const session = await readMacSession();
    const record: Discovery = {
      pid: process.pid,
      baseUrl: `http://127.0.0.1:${address.port}`,
      token: this.token,
      target: this.config.baseUrl,
      supervisorEntry: this.startupSupervisorEntry,
      ...(this.startupSupervisorRevision ? { supervisorRevision: this.startupSupervisorRevision } : {}),
      hostEntry: safeRealpath(this.config.entry),
      ...(process.platform === "darwin" ? { securitySessionId: session?.id ?? null, sessionLaunch: true } : {}),
    };
    writeJson(discoveryPath(this.config.home), record);
    this.syncBuildWatch();
    this.startLivenessWatch();
    if (canResumeHandoff && pendingHandoff && latestOp) {
      void this.resumeHandoff(pendingHandoff, latestOp);
    } else if (this.config.autoBootstrap) {
      void this.bootstrap().catch(() => {});
    }
    const watchPid =
      typeof this.config.watchParentPid === "number" &&
      Number.isInteger(this.config.watchParentPid) &&
      this.config.watchParentPid > 1
        ? this.config.watchParentPid
        : null;
    if (watchPid !== null) {
      const checkParent = () => {
        try {
          process.kill(watchPid, 0);
        } catch (err) {
          if ((err as NodeJS.ErrnoException | null)?.code === "ESRCH") {
            void this.shutdown({ forceKillChild: true });
          }
        }
      };
      this.parentWatchTimer = setInterval(checkParent, 500);
      this.parentWatchTimer.unref?.();
      checkParent();
    }
    process.on("SIGTERM", () => void this.shutdown());
    process.on("SIGINT", () => void this.shutdown());
    process.on("unhandledRejection", (reason) => {
      process.stderr.write(
        `[ramulus-supervisor] unhandled rejection: ${reason instanceof Error ? (reason.stack ?? reason.message) : String(reason)}\n`,
      );
    });
    process.on("uncaughtException", (error) => {
      process.stderr.write(
        `[ramulus-supervisor] uncaught exception: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
      );
    });
  }

  private async handle(request: IncomingMessage, response: ServerResponse) {
    if (request.method === "GET" && request.url === "/status") {
      send(response, 200, (await this.readStatus()).status);
    } else if (request.method === "GET" && request.url?.startsWith("/operations/")) {
      const id = request.url.slice("/operations/".length);
      if (!serviceId(id)) throw new Error("Invalid operation ID");
      this.recover();
      send(response, 200, this.journal.operations[id] ?? null);
    } else if (request.method === "POST") {
      const input = await body(request);
      if (request.url === "/agent-session" && process.platform === "darwin") {
        const owned = this.owned;
        const { instanceId, sessionId, endpoint, pid } = input;
        const record = readJson<Discovery>(discoveryPath(this.config.home));
        if (
          record?.pid !== process.pid ||
          !record.securitySessionId ||
          record.securitySessionId === sessionId ||
          !owned ||
          this.closing ||
          !owned.ready ||
          owned.ended ||
          !owned.child.connected ||
          owned.id !== instanceId ||
          typeof sessionId !== "string" ||
          !/^[0-9a-f]{1,8}$/.test(sessionId)
        )
          throw new Error("The local Host changed during session recovery");
        if (
          owned.launcher?.sessionId === sessionId &&
          processExists(owned.launcher.pid) &&
          existsSync(owned.launcher.socket)
        ) {
          send(response, 200, { active: true, installed: false });
        } else if (!endpoint) {
          send(response, 200, { active: false });
        } else {
          if (
            !isSessionEndpoint(endpoint) ||
            typeof pid !== "number" ||
            !Number.isSafeInteger(pid) ||
            pid <= 1 ||
            !processExists(pid)
          )
            throw new Error("Invalid macOS session launcher");
          owned.launcher = { sessionId, pid, socket: endpoint.socket };
          owned.child.send({ type: "agent.session", instanceId, endpoint, sessionId }, (error) => {
            if (error && owned.launcher?.pid === pid) delete owned.launcher;
          });
          send(response, 200, { active: true, installed: true });
        }
      } else if (request.url === "/review" && isAction(input.action)) {
        send(response, 200, await this.review(input.action));
      } else if (request.url === "/apply" && serviceId(input.id)) {
        send(response, 200, await this.apply(input.id));
      } else if (request.url === "/defer-restart") {
        const req: LocalHostDeferRestartRequest = {
          reason: input.reason === "build_outdated" ? "build_outdated" : "operator",
          trigger: input.trigger === "auto" ? "auto" : "operator",
          ...(input.handoffSupervisor === true ? { handoffSupervisor: true } : {}),
          ...(typeof input.nextEntry === "string" ? { nextEntry: input.nextEntry } : {}),
          ...(typeof input.nextSupervisorEntry === "string" ? { nextSupervisorEntry: input.nextSupervisorEntry } : {}),
          ...(typeof input.nextBuiltinsDir === "string" ? { nextBuiltinsDir: input.nextBuiltinsDir } : {}),
          ...(typeof input.nextBundledRuntimesDir === "string"
            ? { nextBundledRuntimesDir: input.nextBundledRuntimesDir }
            : {}),
        };
        send(response, 200, await this.deferRestart(req));
      } else if (request.url === "/cancel-deferred-restart") {
        send(response, 200, await this.cancelDeferredRestart());
      } else if (request.url === "/config") {
        if (typeof input.autoUpgradeWatch === "boolean") {
          this.autoUpgradeWatch = input.autoUpgradeWatch;
          this.syncBuildWatch();
        }
        send(response, 200, { autoUpgradeWatch: this.autoUpgradeWatch });
      } else if (request.url === "/bootstrap") {
        const operationId = serviceId(input.operationId) ? input.operationId : undefined;
        send(response, 200, await this.bootstrap(operationId));
      } else if (request.url === "/shutdown") {
        if (input.pid !== undefined && input.pid !== process.pid) {
          send(response, 409, { error: "Local Host supervisor PID mismatch" });
          return;
        }
        const trigger = () => {
          void this.shutdown();
        };
        response.once("finish", trigger);
        response.once("close", trigger);
        send(response, 200, { shuttingDown: true, pid: process.pid });
      } else {
        send(response, 404, { error: "Unknown local Host control request" });
      }
    } else {
      send(response, 404, { error: "Unknown local Host control request" });
    }
  }
}

function storageFailure(message: string): Pick<LocalHostStep, "failure"> {
  if (/insufficient disk space|database or disk is full|ENOSPC|SQLITE_FULL/i.test(message))
    return { failure: "storage_full" };
  return /SQLite|backup|database|Host identity/i.test(message) ? { failure: "database_check" } : {};
}

function reserveIdle(owned: ManagedProcess) {
  const child = owned.child;
  const requestId = randomUUID();
  const expiresAt = Date.now() + 3000;
  return new Promise<boolean>((resolve) => {
    const finish = (ok: boolean) => {
      clearTimeout(timer);
      child.off("message", reply);
      resolve(ok);
    };
    const reply = (message: { type?: string; requestId?: string; instanceId?: string; idle?: boolean } | null) => {
      if (message?.type === "idleReserved" && message.requestId === requestId && message.instanceId === owned.id)
        finish(message.idle === true && Date.now() < expiresAt - 500 && !owned.ended);
    };
    const timer = setTimeout(() => finish(false), 2000);
    child.on("message", reply);
    try {
      child.send({ type: "reserveIdle", requestId, instanceId: owned.id, expiresAt }, (error) => {
        if (error) finish(false);
      });
    } catch {
      finish(false);
    }
  });
}

function requestShutdown(owned: ManagedProcess) {
  if (owned.ended || !owned.child.connected) return;
  try {
    owned.child.send({ type: "shutdown", instanceId: owned.id }, () => {});
  } catch {
    // The channel may close while the child exits.
  }
}

function probeHostLiveness(owned: ManagedProcess): Promise<"responsive" | "timed_out" | "unconfirmed"> {
  const child = owned.child;
  if (!child.connected || owned.ended) return Promise.resolve("unconfirmed");
  const request: ManagedHostLivenessPing = { type: "liveness.ping", instanceId: owned.id, requestId: randomUUID() };
  return new Promise((resolve) => {
    const startedAt = Date.now();
    let sent = false;
    const finish = (result: "responsive" | "timed_out" | "unconfirmed") => {
      clearTimeout(timer);
      child.off("message", onMessage);
      child.off("disconnect", onDisconnect);
      resolve(result);
    };
    const onMessage = (message: Partial<ManagedHostLivenessPong> | null) => {
      if (
        message?.type === "liveness.pong" &&
        message.instanceId === request.instanceId &&
        message.requestId === request.requestId
      ) {
        finish("responsive");
      }
    };
    const onDisconnect = () => finish("unconfirmed");
    const timer = setTimeout(() => {
      const elapsed = Date.now() - startedAt;
      finish(sent && elapsed >= 0 && elapsed < livenessProbeTimeoutMs * 2 ? "timed_out" : "unconfirmed");
    }, livenessProbeTimeoutMs);
    child.on("message", onMessage);
    child.once("disconnect", onDisconnect);
    try {
      child.send(request, (error) => {
        if (error) finish("unconfirmed");
        else sent = true;
      });
    } catch {
      finish("unconfirmed");
    }
  });
}

async function waitUntil(check: () => boolean, timeout: number) {
  const end = performance.now() + timeout;
  while (!check() && performance.now() < end) await delay(40);
}

if (process.argv[2] === "--preflight-desktop-host") {
  // This path must never acquire a lease, listen, or read or write the product home.
  process.stdout.write(
    JSON.stringify({
      releaseVersion: process.env.RAMULUS_RELEASE_VERSION,
      desktopHostProtocol: DESKTOP_HOST_PROTOCOL,
    }),
  );
} else if (process.argv[2] === "--agent-session") {
  await runSessionLauncher();
} else {
  const config = JSON.parse(process.argv[2] ?? "null") as ServiceConfig;
  config.baseUrl = localUrl(config.baseUrl);
  const release = acquireServiceLease(join(serviceDir(config.home), directoryLease), "Local Host supervisor");
  process.once("exit", release);
  config.home = realpathSync(config.home);
  await new Supervisor(config, release).listen();
}
