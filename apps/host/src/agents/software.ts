// Native-global-first Agent Software Manager covering all external Agents:
// - Detects InstallProvenance (native self-managed, Homebrew, npm/pnpm/bun/yarn, standalone, custom override, ramulus_managed)
// - New installs prioritize native global / package manager and fall back to verified ramulus_managed staging
// - Updates existing CLIs in-place along their provenance (with optional `whenIdle` deferral while turns run)
// - Supports rollback, uninstall, check-all (bounded concurrency 8), update-all (bounded concurrency 4, serialized Homebrew), 6h disk check cache, and ephemeral SSE progress/logs.
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  AGENT_MANIFESTS,
  type AgentRelease,
  agentDistributionSupported,
  binaryOverrideVar,
  checkLatestAgentVersion,
  compareAgentVersions,
  type DetectedToolchains,
  detectInstalledVersionFromPath,
  detectInstallProvenance,
  detectToolchains,
  ensureUserBinSymlink,
  findAgentBinary,
  getAgentManifest,
  listManagedVersions,
  parseVersion,
  pruneOldManagedVersions,
  publishManagedBinary,
  recordManagedStageMeta,
  redact,
  removeManagedBinary,
  removeUserBinSymlinkIfPointingTo,
  resolveAgentRelease,
  resolveSoftwareCapabilities,
  rollbackManagedBinary,
  runCommand,
  runNativeInstall,
  runNativeRollback,
  runNativeUninstall,
  runNativeUpdate,
  type SoftwareProgressUpdate,
  stageAgentRelease,
} from "@ramulus/agents";
import {
  type AgentSoftwareExecutor,
  type AgentSoftwareRequest,
  type AgentSoftwareStatus,
  AgentVersion,
  type InstallProvenance,
  type InstallStrategy,
  ManagedNpmExecutor,
  type Readiness,
  type SoftwareStreamEvent,
} from "@ramulus/core";
import { prepareExecutableRecovery } from "./software-recovery.ts";

const CHECK_AGE_MS = 15 * 60_000;
const DISK_CHECK_CACHE_TTL_MS = 6 * 60 * 60_000;
const INSTALL_TIMEOUT_MS = 12 * 60_000;
const AUTO_CHECK_DELAY_MS = 15_000;
const MAX_CONCURRENT_CHECKS = 8;
const MAX_CONCURRENT_UPDATES = 4;
const MAX_LOG_TAIL = 200;

export const agentSoftwareRoot = (hostDataDir: string) => join(hostDataDir, "executors");

export class AgentSoftwareError extends Error {
  readonly status: 400 | 404 | 409 | 503;
  readonly code: string;

  constructor(status: 400 | 404 | 409 | 503, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export interface AgentSoftwareTools {
  supported: typeof agentDistributionSupported;
  resolve: typeof resolveAgentRelease;
  stage: typeof stageAgentRelease;
  checkLatest: typeof checkLatestAgentVersion;
  nativeInstall: typeof runNativeInstall;
  nativeUpdate: typeof runNativeUpdate;
  nativeRollback: typeof runNativeRollback;
  nativeUninstall: typeof runNativeUninstall;
}

export interface AgentSoftwareOptions {
  env: NodeJS.ProcessEnv;
  getEnv?: () => NodeJS.ProcessEnv;
  cachePath?: string;
  autoCheckOnStart?: boolean;
  tools?: Partial<AgentSoftwareTools>;
  activeRunsFor?: (executor: AgentSoftwareExecutor) => number;
  resolveBinaryOverride?: (id: AgentSoftwareExecutor) => string | null;
  onEvent?: (event: SoftwareStreamEvent) => void;
}

type Operation = Exclude<AgentSoftwareRequest, { action: "cancel" }>;
type Job = { controller: AbortController; done: Promise<void> };
type VersionCheck = { version: string; at: number; source: string };

function versionSource(provenance: InstallProvenance | null): string {
  if (provenance?.kind === "homebrew") {
    return `brew:${provenance.isCask ? "cask" : "formula"}:${provenance.formula}`;
  }
  if (provenance?.kind === "package_manager") return `${provenance.manager}:${provenance.packageName}`;
  return provenance?.kind ?? "missing";
}

interface State {
  phase: AgentSoftwareStatus["phase"];
  operation: AgentSoftwareStatus["operation"];
  operationId: string | null;
  progress: number | null;
  downloadedBytes: number | null;
  totalBytes: number | null;
  bytesPerSecond: number | null;
  stepLabel: string | null;
  logTail: string[];
  checked: (VersionCheck & { release: AgentRelease | null }) | null;
  verifiedVersion: { path: string; version: string } | null;
  queuedUpdate: { version?: string | undefined; channel?: "stable" | "prerelease" | "canary" | undefined } | null;
  error: string | null;
  job: Job | null;
}

interface Installation {
  source: AgentSoftwareStatus["source"];
  version: string | null;
  path: string | null;
  provenance: InstallProvenance | null;
  error: string | null;
}

const EXTERNAL_EXECUTORS = AGENT_MANIFESTS.filter((m) => m.tier !== "builtin").map((m) => m.id);

export class AgentSoftware {
  private readonly states = new Map<AgentSoftwareExecutor, State>();
  private readonly root: string;
  private readonly options: AgentSoftwareOptions;
  private readonly readiness: (id: AgentSoftwareExecutor) => Readiness | null;
  private readonly onActivated: (executor: AgentSoftwareExecutor) => void;
  private readonly tools: AgentSoftwareTools;
  private readonly cachePath: string | null;
  private cacheSaveChain: Promise<void> = Promise.resolve();
  private autoCheckTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;

  constructor(
    root: string,
    options: AgentSoftwareOptions,
    readiness: (id: AgentSoftwareExecutor) => Readiness | null,
    onActivated: (executor: AgentSoftwareExecutor) => void,
  ) {
    this.root = root;
    this.options = options;
    this.readiness = readiness;
    this.onActivated = onActivated;
    this.cachePath = options.cachePath ?? null;
    this.tools = {
      supported: agentDistributionSupported,
      resolve: resolveAgentRelease,
      stage: stageAgentRelease,
      checkLatest: checkLatestAgentVersion,
      nativeInstall: runNativeInstall,
      nativeUpdate: runNativeUpdate,
      nativeRollback: runNativeRollback,
      nativeUninstall: runNativeUninstall,
      ...options.tools,
    };
    for (const id of EXTERNAL_EXECUTORS) {
      this.states.set(id, {
        phase: "idle",
        operation: null,
        operationId: null,
        progress: null,
        downloadedBytes: null,
        totalBytes: null,
        bytesPerSecond: null,
        stepLabel: null,
        logTail: [],
        checked: null,
        verifiedVersion: null,
        queuedUpdate: null,
        error: null,
        job: null,
      });
    }
    void this.loadCheckCache().then((fresh) => {
      if (!fresh && options.autoCheckOnStart && !this.closed) {
        this.autoCheckTimer = setTimeout(() => {
          this.autoCheckTimer = null;
          if (!this.closed) void this.checkAll().catch(() => {});
        }, AUTO_CHECK_DELAY_MS);
        this.autoCheckTimer.unref?.();
      }
    });
  }

  private async loadCheckCache(): Promise<boolean> {
    if (!this.cachePath) return false;
    try {
      const raw = JSON.parse(await readFile(this.cachePath, "utf8")) as {
        checkedAt?: number;
        entries?: Record<string, VersionCheck>;
      };
      const now = Date.now();
      let anyFresh = false;
      for (const [id, entry] of Object.entries(raw.entries ?? {})) {
        const state = this.states.get(id as AgentSoftwareExecutor);
        if (!state || !entry?.version || typeof entry.at !== "number" || typeof entry.source !== "string") continue;
        if (now - entry.at <= DISK_CHECK_CACHE_TTL_MS && AgentVersion.safeParse(entry.version).success) {
          state.checked = { version: entry.version, release: null, at: entry.at, source: entry.source };
          anyFresh = true;
        }
      }
      return anyFresh && typeof raw.checkedAt === "number" && now - raw.checkedAt <= DISK_CHECK_CACHE_TTL_MS;
    } catch {
      return false;
    }
  }

  private saveCheckCache(): Promise<void> {
    if (!this.cachePath || this.closed) return Promise.resolve();
    const cachePath = this.cachePath;
    const write = async () => {
      if (this.closed) return;
      const entries: Record<string, VersionCheck> = {};
      for (const [id, state] of this.states) {
        if (state.checked) {
          const { version, at, source } = state.checked;
          entries[id] = { version, at, source };
        }
      }
      const tmp = `${cachePath}.${randomUUID()}.tmp`;
      try {
        await mkdir(dirname(cachePath), { recursive: true, mode: 0o700 });
        await writeFile(tmp, JSON.stringify({ checkedAt: Date.now(), entries }), { mode: 0o600 });
        await rename(tmp, cachePath);
      } catch {
        await rm(tmp, { force: true }).catch(() => undefined);
      }
    };
    const next = this.cacheSaveChain.then(write, write);
    this.cacheSaveChain = next.catch(() => {});
    return next;
  }

  private currentEnv(): NodeJS.ProcessEnv {
    return this.options.getEnv?.() ?? this.options.env;
  }

  private async detectCurrentToolchains(): Promise<DetectedToolchains> {
    const env = this.currentEnv();
    const detected = await detectToolchains(env);
    if (this.options.tools?.supported) {
      return { ...detected, managedSupported: Boolean(this.tools.supported(env)) };
    }
    return detected;
  }

  private markActivated(id: AgentSoftwareExecutor): void {
    findAgentBinary.invalidateCache();
    this.onActivated(id);
  }

  private listWithToolchains(toolchains: DetectedToolchains): Promise<AgentSoftwareStatus[]> {
    return Promise.all([...this.states].map(([id, state]) => this.view(id, state, toolchains)));
  }

  async list(): Promise<AgentSoftwareStatus[]> {
    const toolchains = await this.detectCurrentToolchains();
    return this.listWithToolchains(toolchains);
  }

  async status(id: AgentSoftwareExecutor): Promise<AgentSoftwareStatus | null> {
    const state = this.states.get(id);
    if (!state) return null;
    const toolchains = await this.detectCurrentToolchains();
    return this.view(id, state, toolchains);
  }

  private async emitStatus(id: AgentSoftwareExecutor, state: State, toolchains?: DetectedToolchains): Promise<void> {
    if (!this.options.onEvent || this.closed) return;
    try {
      const resolvedToolchains = toolchains ?? (await this.detectCurrentToolchains());
      const snapshot = await this.view(id, state, resolvedToolchains);
      if (!this.closed) this.options.onEvent({ type: "agentSoftware.updated", status: snapshot });
    } catch {
      // Ignore transient races with concurrent uninstall or Host shutdown
    }
  }

  private appendLog(id: AgentSoftwareExecutor, state: State, line: string): void {
    const clean = redact(line).trim();
    if (!clean) return;
    state.logTail.push(clean);
    if (state.logTail.length > MAX_LOG_TAIL) state.logTail.splice(0, state.logTail.length - MAX_LOG_TAIL);
    if (this.options.onEvent && state.operationId) {
      this.options.onEvent({
        type: "agentSoftware.log",
        executor: id,
        operationId: state.operationId,
        line: clean,
      });
    }
  }

  /** Called by Host runtime whenever a turn finishes so queued `whenIdle` updates can run automatically. */
  notifyExecutorIdle(executor: AgentSoftwareExecutor): void {
    if (this.closed) return;
    const state = this.states.get(executor);
    if (!state || state.phase !== "queued_until_idle" || !state.queuedUpdate || state.job) return;
    const active = this.options.activeRunsFor?.(executor) ?? 0;
    if (active > 0) return;
    const queued = state.queuedUpdate;
    state.queuedUpdate = null;
    void this.request(executor, {
      action: "update",
      ...(queued.version ? { version: queued.version } : {}),
      ...(queued.channel ? { channel: queued.channel } : {}),
    }).catch(() => {});
  }

  async checkAll(): Promise<AgentSoftwareStatus[]> {
    const toolchains = await this.detectCurrentToolchains();
    const ids = [...this.states.keys()];
    const queue = [...ids];
    const workers = Array.from({ length: Math.min(MAX_CONCURRENT_CHECKS, queue.length) }, async () => {
      while (queue.length > 0 && !this.closed) {
        const id = queue.shift();
        if (!id) break;
        const state = this.states.get(id);
        if (!state || state.job) continue;
        try {
          await this.requestInternal(id, { action: "check" }, { toolchains, deferCacheSave: true });
          const refreshed = this.states.get(id);
          if (refreshed?.job) await refreshed.job.done;
        } catch {
          // isolate single agent check errors
        }
      }
    });
    await Promise.all(workers);
    await this.saveCheckCache();
    return this.listWithToolchains(toolchains);
  }

  async updateAll(): Promise<{
    started: AgentSoftwareExecutor[];
    queued: AgentSoftwareExecutor[];
    skipped: AgentSoftwareExecutor[];
  }> {
    const toolchains = await this.detectCurrentToolchains();
    const statuses = await this.listWithToolchains(toolchains);
    const candidates = statuses.filter(
      (s) => s.updateAvailable && s.canUpdate && s.phase !== "installing" && s.phase !== "downloading",
    );
    const started: AgentSoftwareExecutor[] = [];
    const queued: AgentSoftwareExecutor[] = [];
    const skipped: AgentSoftwareExecutor[] = [];
    let activeCount = 0;
    let activeHomebrew = 0;
    let draining = false;

    const isHomebrew = (item: AgentSoftwareStatus) => item.provenance?.kind === "homebrew";
    const busyCandidates = candidates.filter((item) => item.activeRunCount > 0);
    const idleQueue = candidates.filter((item) => item.activeRunCount === 0);

    const takeNextEligible = (): AgentSoftwareStatus | undefined => {
      const idx = idleQueue.findIndex((item) => !isHomebrew(item) || activeHomebrew === 0);
      if (idx < 0) return undefined;
      return idleQueue.splice(idx, 1)[0];
    };

    const launchCandidate = async (
      item: AgentSoftwareStatus,
      options: { whenIdle: boolean; recordOutcome: boolean },
    ): Promise<boolean> => {
      const homebrew = isHomebrew(item);
      activeCount += 1;
      if (homebrew) activeHomebrew += 1;
      let attachedDone = false;
      try {
        const res = await this.requestInternal(
          item.executor,
          {
            action: "update",
            ...(item.latestVersion ? { version: item.latestVersion } : {}),
            whenIdle: options.whenIdle,
          },
          { toolchains },
        );
        if (res.phase === "queued_until_idle") {
          if (options.recordOutcome) queued.push(item.executor);
          return false;
        }
        if (options.recordOutcome) started.push(item.executor);
        const done = this.states.get(item.executor)?.job?.done;
        if (done) {
          attachedDone = true;
          void done.finally(() => {
            activeCount -= 1;
            if (homebrew) activeHomebrew -= 1;
            if (draining) drainEligible();
          });
        }
        return attachedDone;
      } catch {
        if (options.recordOutcome) skipped.push(item.executor);
        return false;
      } finally {
        if (!attachedDone) {
          activeCount -= 1;
          if (homebrew) activeHomebrew -= 1;
        }
      }
    };

    const drainEligible = (): void => {
      if (this.closed) return;
      while (activeCount < MAX_CONCURRENT_UPDATES && idleQueue.length > 0 && !this.closed) {
        const next = takeNextEligible();
        if (!next) break;
        const whenIdle = (this.options.activeRunsFor?.(next.executor) ?? 0) > 0;
        void launchCandidate(next, { whenIdle, recordOutcome: false }).then((hasActiveJob) => {
          if (!hasActiveJob) drainEligible();
        });
      }
    };

    // 1. Deterministically queue busy candidates (`whenIdle`) without consuming active update slots.
    for (const item of busyCandidates) {
      if (this.closed) break;
      await launchCandidate(item, { whenIdle: true, recordOutcome: true });
    }

    // 2. Deterministically launch the initial wave up to MAX_CONCURRENT_UPDATES (at most 1 Homebrew at a time).
    while (activeCount < MAX_CONCURRENT_UPDATES && idleQueue.length > 0 && !this.closed) {
      const item = takeNextEligible();
      if (!item) break;
      await launchCandidate(item, { whenIdle: false, recordOutcome: true });
    }

    // 3. Drain remaining candidates in the background as active slots complete.
    draining = true;
    drainEligible();

    return { started, queued, skipped };
  }

  request(id: AgentSoftwareExecutor, input: AgentSoftwareRequest): Promise<AgentSoftwareStatus> {
    return this.requestInternal(id, input);
  }

  private async requestInternal(
    id: AgentSoftwareExecutor,
    input: AgentSoftwareRequest,
    context: { toolchains?: DetectedToolchains; deferCacheSave?: boolean } = {},
  ): Promise<AgentSoftwareStatus> {
    const state = this.states.get(id);
    if (!state) throw new AgentSoftwareError(404, "not_found", "Executor not found");
    if (this.closed) throw new AgentSoftwareError(503, "host_closing", "Host is shutting down");

    const toolchains = context.toolchains ?? (await this.detectCurrentToolchains());

    if (input.action === "cancel") {
      if (state.phase === "queued_until_idle" && (!state.operationId || input.operationId === state.operationId)) {
        state.queuedUpdate = null;
        state.phase = "cancelled";
        state.stepLabel = "Cancelled queued update";
        void this.emitStatus(id, state, toolchains);
        return this.view(id, state, toolchains);
      }
      if (input.operationId !== state.operationId) {
        throw new AgentSoftwareError(409, "operation_changed", "Current software operation has changed");
      }
      if (state.job && state.phase !== "activating" && state.phase !== "complete") {
        state.phase = "cancelling";
        state.stepLabel = "Cancelling…";
        state.job.controller.abort();
        void this.emitStatus(id, state, toolchains);
      }
      return this.view(id, state, toolchains);
    }

    if (state.job || state.queuedUpdate)
      throw new AgentSoftwareError(409, "software_busy", "A software operation is already running for this executor");

    const previousOperation = state.operationId;
    const current = await this.installed(id);
    if (input.action !== "check" && current.provenance?.kind === "custom_override") {
      throw new AgentSoftwareError(
        409,
        "custom_override_protected",
        "This executor uses a custom path override. Manage this installation manually.",
      );
    }
    const hasManagedRollback = ManagedNpmExecutor.safeParse(id).success
      ? (await listManagedVersions(this.root, id)).length > 1
      : false;
    // Another caller can win admission while the filesystem checks above are pending.
    if (this.closed) throw new AgentSoftwareError(503, "host_closing", "Host is shutting down");
    if (state.operationId !== previousOperation || state.job || state.queuedUpdate)
      throw new AgentSoftwareError(409, "software_busy", "A software operation is already running for this executor");
    if (state.checked && state.checked.source !== versionSource(current.provenance)) {
      state.checked = null;
      if (input.action === "update" && input.version)
        throw new AgentSoftwareError(
          409,
          "installation_changed",
          "Installation source changed. Check for updates again.",
        );
    }
    const caps = resolveSoftwareCapabilities(id, current.provenance, toolchains, hasManagedRollback);

    // Handle `whenIdle` graceful deferral while an agent has live turns running
    if (input.action === "update" && input.whenIdle && (this.options.activeRunsFor?.(id) ?? 0) > 0) {
      state.phase = "queued_until_idle";
      state.operation = "update";
      state.operationId = randomUUID();
      state.queuedUpdate = { version: input.version, channel: input.channel };
      state.stepLabel = "Waiting for active sessions to finish before updating…";
      state.error = null;
      void this.emitStatus(id, state, toolchains);
      return this.view(id, state, toolchains);
    }

    // Validate explicit managed release check when using ramulus_managed explicitly with a pinned version
    const effectiveStrategy = this.resolveStrategy(id, input, caps);
    const manifest = getAgentManifest(id);
    const usesRemoteScriptInstall = Boolean(
      effectiveStrategy === "native_default" && manifest?.installer?.usesRemoteScript,
    );
    if (
      input.action === "install" &&
      (usesRemoteScriptInstall ||
        (caps.requiresInstallConfirmation && effectiveStrategy === caps.availableStrategies[0])) &&
      input.confirmedExternalInstaller !== true
    ) {
      throw new AgentSoftwareError(
        400,
        "confirmation_required",
        `Installing ${manifest?.name ?? id} executes an external vendor installer script; explicit confirmation is required`,
      );
    }
    if (
      input.action === "install" &&
      effectiveStrategy === "ramulus_managed" &&
      input.version &&
      (!state.checked || state.checked.version !== input.version || Date.now() - state.checked.at > CHECK_AGE_MS)
    ) {
      throw new AgentSoftwareError(
        409,
        "release_check_required",
        "Check and confirm the release version to install first",
      );
    }
    if (
      input.action === "update" &&
      current.source === "managed" &&
      input.version &&
      (!state.checked || state.checked.version !== input.version || Date.now() - state.checked.at > CHECK_AGE_MS)
    ) {
      throw new AgentSoftwareError(
        409,
        "release_check_required",
        "Check and confirm the release version to update to first",
      );
    }

    const controller = new AbortController();
    state.phase = input.action === "check" ? "checking" : "resolving";
    state.operation = input.action;
    state.operationId = randomUUID();
    state.progress = null;
    state.downloadedBytes = null;
    state.totalBytes = null;
    state.bytesPerSecond = null;
    state.stepLabel =
      input.action === "check"
        ? "Checking latest version…"
        : input.action === "install"
          ? "Preparing installation…"
          : input.action === "update"
            ? "Preparing in-place upgrade…"
            : input.action === "rollback"
              ? "Rolling back version…"
              : "Uninstalling…";
    state.logTail = [];
    state.error = null;
    state.queuedUpdate = null;

    const checkedSnapshot = state.checked;
    if (input.action === "check") state.checked = null;

    const done = Promise.resolve()
      .then(() =>
        this.run(
          id,
          state,
          input,
          effectiveStrategy,
          caps,
          checkedSnapshot,
          controller.signal,
          toolchains,
          Boolean(context.deferCacheSave),
        ),
      )
      .catch((err: unknown) => {
        state.error = controller.signal.aborted ? null : this.failure(state, err);
        state.phase = controller.signal.aborted ? "cancelled" : "failed";
        state.progress = null;
        state.downloadedBytes = null;
        state.totalBytes = null;
        state.bytesPerSecond = null;
        state.stepLabel = controller.signal.aborted ? "Cancelled" : state.error;
        if (state.error) this.appendLog(id, state, `Error: ${state.error}`);
      })
      .finally(() => {
        state.job = null;
        void this.emitStatus(id, state, input.action === "check" ? toolchains : undefined);
      });

    state.job = { controller, done };
    void this.emitStatus(id, state, toolchains);
    return this.view(id, { ...state }, toolchains);
  }

  private resolveStrategy(
    id: AgentSoftwareExecutor,
    input: Operation,
    caps: ReturnType<typeof resolveSoftwareCapabilities>,
  ): InstallStrategy {
    if (input.action !== "install") return "native_default";
    const requested = input.strategy ?? caps.availableStrategies[0] ?? "native_default";
    if (caps.availableStrategies.includes(requested)) return requested;
    if (input.strategy) {
      throw new AgentSoftwareError(
        409,
        "software_unsupported",
        "The selected installation method is unavailable on this Host.",
      );
    }
    const firstAvailable = caps.availableStrategies[0];
    if (firstAvailable) return firstAvailable;
    if (ManagedNpmExecutor.safeParse(id).success && this.tools.supported(this.currentEnv())) return "ramulus_managed";
    return requested;
  }

  private buildInstallPlan(
    id: AgentSoftwareExecutor,
    op: Extract<Operation, { action: "install" }>,
    primaryStrategy: InstallStrategy,
    caps: ReturnType<typeof resolveSoftwareCapabilities>,
    env: NodeJS.ProcessEnv,
  ): InstallStrategy[] {
    // Honor explicitly chosen strategies while keeping intra-strategy resilience inside the runner.
    if (op.strategy) return [primaryStrategy];
    const manifest = getAgentManifest(id);
    const plan: InstallStrategy[] = [primaryStrategy];
    const canAppend = (candidate: InstallStrategy) => {
      if (plan.includes(candidate)) return false;
      // Never silently escalate into an unconfirmed remote vendor script.
      if (
        candidate === "native_default" &&
        manifest?.installer?.usesRemoteScript &&
        op.confirmedExternalInstaller !== true
      ) {
        return false;
      }
      return true;
    };
    for (const candidate of caps.availableStrategies) {
      if (canAppend(candidate)) plan.push(candidate);
    }
    if (ManagedNpmExecutor.safeParse(id).success && this.tools.supported(env) && canAppend("ramulus_managed")) {
      plan.push("ramulus_managed");
    }
    return plan;
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.autoCheckTimer) {
      clearTimeout(this.autoCheckTimer);
      this.autoCheckTimer = null;
    }
    const waiting: Promise<void>[] = [];
    for (const state of this.states.values()) {
      if (!state.job) continue;
      if (state.phase !== "activating") state.job.controller.abort();
      waiting.push(state.job.done);
    }
    await Promise.all(waiting);
  }

  private async installed(id: AgentSoftwareExecutor): Promise<Installation> {
    const manifest = getAgentManifest(id);
    const command = manifest?.command;
    if (!command) return { source: "missing", path: null, version: null, provenance: null, error: null };
    const env = this.currentEnv();
    const override = this.options.resolveBinaryOverride?.(id)?.trim() || null;
    let binary: Awaited<ReturnType<typeof findAgentBinary>>;
    try {
      binary = await findAgentBinary(id, command, env, this.root, override);
    } catch {
      return {
        source: "managed",
        path: null,
        version: null,
        provenance: null,
        error: "Unable to read managed versions; check the Host executors directory",
      };
    }
    const probed = this.readiness(id);
    const verified = this.states.get(id)?.verifiedVersion ?? null;
    const externalOverride = Boolean(override || env[binaryOverrideVar(id)]?.trim());
    const binarySourceKind = binary?.overridden ? "override" : binary?.source === "managed" ? "managed" : "path";
    const fastPathVersion =
      binary &&
      !binary.version &&
      !(verified && verified.path === binary.path) &&
      !(probed?.binary === binary.path && probed.version)
        ? await detectInstalledVersionFromPath(binary.path, { source: binarySourceKind }).catch(() => null)
        : null;
    const version =
      binary?.version ??
      (binary && verified && verified.path === binary.path ? verified.version : null) ??
      (binary && probed?.binary === binary.path ? probed.version : null) ??
      fastPathVersion;
    const provenance = binary
      ? await detectInstallProvenance(id, binary.path, {
          managedRoot: this.root,
          managedVersion: version,
          source: binarySourceKind,
          env,
        }).catch(() => null)
      : null;

    return {
      source: binary?.source ?? (externalOverride ? "external" : "missing"),
      path: binary?.path ?? null,
      version,
      provenance,
      error: null,
    };
  }

  private async view(
    id: AgentSoftwareExecutor,
    state: State,
    toolchains: Awaited<ReturnType<typeof detectToolchains>>,
  ): Promise<AgentSoftwareStatus> {
    // Capture state fields BEFORE awaiting filesystem reads so phase & installedVersion
    // never skew when a background operation completes mid-request.
    const snap = {
      phase: state.phase,
      operation: state.operation,
      operationId: state.operationId,
      progress: state.progress,
      downloadedBytes: state.downloadedBytes,
      totalBytes: state.totalBytes,
      bytesPerSecond: state.bytesPerSecond,
      stepLabel: state.stepLabel,
      logTail: [...state.logTail],
      checked: state.checked,
      error: state.error,
    };
    const { source, version, provenance, error } = await this.installed(id);
    const checked = snap.checked?.source === versionSource(provenance) ? snap.checked : null;
    const latestVersion = checked?.version ?? null;
    const order = version && latestVersion ? compareAgentVersions(version, latestVersion) : null;
    const comparison =
      source === "missing"
        ? "missing"
        : order === null
          ? "unknown"
          : order < 0
            ? "behind"
            : order > 0
              ? "ahead"
              : "current";
    const hasManagedRollback =
      source === "managed" && ManagedNpmExecutor.safeParse(id).success
        ? (await listManagedVersions(this.root, id)).some((item) => !item.isCurrent)
        : false;
    const caps = resolveSoftwareCapabilities(id, provenance, toolchains, hasManagedRollback);
    const activeRunCount = this.options.activeRunsFor?.(id) ?? 0;
    const canRollback = !this.closed && (hasManagedRollback || (!error && source !== "missing" && caps.canRollback));

    return {
      executor: id,
      source,
      provenance,
      available:
        canRollback ||
        (!this.closed && !error && (source === "missing" ? caps.canInstall : caps.canUpdate || caps.canUninstall)),
      canInstall: !this.closed && !error && source === "missing" && caps.canInstall,
      canUpdate: !this.closed && !error && source !== "missing" && caps.canUpdate,
      canRollback,
      canUninstall: !this.closed && !error && source !== "missing" && caps.canUninstall,
      requiresInstallConfirmation: caps.requiresInstallConfirmation,
      installSummary: caps.installSummary,
      updateStrategyLabel: caps.updateStrategyLabel,
      availableStrategies: caps.availableStrategies,
      installedVersion: version,
      latestVersion,
      comparison,
      updateAvailable: comparison === "behind",
      activeRunCount,
      phase: snap.phase,
      operation: snap.operation,
      operationId: snap.operationId,
      progress: snap.progress,
      downloadedBytes: snap.downloadedBytes,
      totalBytes: snap.totalBytes,
      bytesPerSecond: snap.bytesPerSecond,
      stepLabel: snap.stepLabel,
      logTail: snap.logTail,
      checkedAt: checked?.at ?? null,
      error: snap.error ?? error,
    };
  }

  private async run(
    id: AgentSoftwareExecutor,
    state: State,
    op: Operation,
    strategy: InstallStrategy,
    caps: ReturnType<typeof resolveSoftwareCapabilities>,
    checkedSnapshot: State["checked"],
    cancellation: AbortSignal,
    toolchains: DetectedToolchains,
    deferCacheSave: boolean,
  ) {
    const signal = AbortSignal.any([cancellation, AbortSignal.timeout(INSTALL_TIMEOUT_MS)]);
    const env = this.currentEnv();
    const manifest = getAgentManifest(id);
    if (!manifest) throw new AgentSoftwareError(404, "not_found", "Executor not found");

    let lastProgressEmitAt = 0;

    const setPhase = (phase: AgentSoftwareStatus["phase"], stepLabel: string, progress: number | null) => {
      if (signal.aborted) return;
      state.phase = phase;
      state.stepLabel = stepLabel;
      state.progress = progress;
      if (phase !== "downloading" && phase !== "installing") {
        state.downloadedBytes = null;
        state.totalBytes = null;
        state.bytesPerSecond = null;
      }
      lastProgressEmitAt = Date.now();
      void this.emitStatus(id, state, toolchains);
    };

    const applyProgress = (update: SoftwareProgressUpdate) => {
      if (signal.aborted) return;
      const phaseChanged = Boolean(update.phase && update.phase !== state.phase);
      if (update.phase) {
        state.phase = update.phase;
        if (update.phase !== "downloading" && update.phase !== "installing") {
          state.downloadedBytes = null;
          state.totalBytes = null;
          state.bytesPerSecond = null;
        }
      }
      if (update.stepLabel !== undefined) state.stepLabel = update.stepLabel;
      if (update.progress !== undefined) state.progress = update.progress;
      if (update.downloadedBytes !== undefined) state.downloadedBytes = update.downloadedBytes;
      if (update.totalBytes !== undefined) state.totalBytes = update.totalBytes;
      if (update.bytesPerSecond !== undefined) state.bytesPerSecond = update.bytesPerSecond;

      // Never carry over a smaller stale totalBytes from an earlier file/step when downloadedBytes exceeds it.
      if (state.downloadedBytes !== null && state.totalBytes !== null && state.downloadedBytes > state.totalBytes) {
        state.totalBytes = null;
        if (update.progress === undefined) state.progress = null;
      }

      const now = Date.now();
      if (phaseChanged || update.progress === 100 || now - lastProgressEmitAt >= 160) {
        lastProgressEmitAt = now;
        void this.emitStatus(id, state, toolchains);
      }
    };

    const verifyNativeBinary = async (action: "install" | "update", targetVersion: string | null = null) => {
      setPhase("verifying", `Verifying ${manifest.name} ${action === "install" ? "installation" : "upgrade"}…`, 96);
      state.verifiedVersion = null;
      // A native updater may swap and relaunch the executable on first use.
      // Recheck only the active command, within one budget across attempts.
      const budget = action === "update" ? 45_000 : 20_000;
      const deadline = Date.now() + budget;
      let problem = "";
      for (const wait of [0, 250, 750]) {
        if (wait) {
          this.appendLog(id, state, `Rechecking the active ${manifest.name} executable…`);
          await delay(wait, undefined, { signal });
        }
        signal.throwIfAborted();
        findAgentBinary.invalidateCache();
        const after = await this.installed(id);
        const path = after.path;
        if (!path) {
          problem = `Could not find ${manifest.command ?? manifest.name} on PATH. Check the install location in the logs.`;
          continue;
        }

        const result = await runCommand(path, ["--version"], {
          env,
          timeoutMs: Math.max(1, deadline - Date.now()),
          signal,
        });
        signal.throwIfAborted();
        if (!result.ok) {
          if (result.failure === "timed out") throw new Error(`Timed out verifying ${manifest.name} (${path}).`);
          problem = `Could not verify ${manifest.name} (${path}) with --version. ${result.failure ?? "Check the installation log."}`;
          continue;
        }

        const reported = parseVersion(result.stdout.trim() || result.stderr);
        const version = AgentVersion.safeParse(reported).success
          ? reported
          : await detectInstalledVersionFromPath(path, {
              source:
                after.provenance?.kind === "custom_override"
                  ? "override"
                  : after.source === "managed"
                    ? "managed"
                    : "path",
            }).catch(() => null);
        signal.throwIfAborted();
        if (!version) {
          problem = `Could not determine the active ${manifest.name} version (${path}). Check the installation log.`;
          continue;
        }
        state.verifiedVersion = { path, version };
        if (targetVersion && version !== targetVersion && (compareAgentVersions(version, targetVersion) ?? -1) < 0) {
          problem = `Active ${manifest.name} (${path}) reports v${version}, expected v${targetVersion}. Check the installation log and the active installation.`;
          continue;
        }
        this.appendLog(id, state, `Verified active binary: ${path} (v${version})`);
        return;
      }
      throw new Error(problem);
    };

    if (op.action === "check") {
      const managedId = ManagedNpmExecutor.safeParse(id);
      const current = await this.installed(id);
      const source = versionSource(current.provenance);
      if (managedId.success && this.options.tools?.resolve) {
        const release = await this.tools.resolve(managedId.data, signal);
        signal.throwIfAborted();
        AgentVersion.parse(release.version);
        state.checked = { version: release.version, source, release, at: Date.now() };
      } else {
        let latest = await this.tools.checkLatest(id, {
          env,
          binary: current.path,
          provenance: current.provenance,
          signal,
        });
        let release: AgentRelease | null = null;
        if (!latest && current.source !== "external" && managedId.success && this.tools.supported(env)) {
          release = await this.tools.resolve(managedId.data, signal).catch(() => null);
          latest = release?.version ?? null;
        }
        signal.throwIfAborted();
        if (latest && AgentVersion.safeParse(latest).success) {
          state.checked = { version: latest, source, release, at: Date.now() };
        } else if (checkedSnapshot?.source === source && Date.now() - checkedSnapshot.at <= DISK_CHECK_CACHE_TTL_MS) {
          state.checked = checkedSnapshot;
          this.appendLog(id, state, "Version check unavailable. Keeping the last check for this installation source.");
        }
      }
      state.phase = "complete";
      state.progress = 100;
      state.stepLabel = !state.checked
        ? "Version check unavailable"
        : state.checked === checkedSnapshot
          ? `Last known version ${state.checked.version}`
          : `Latest version ${state.checked.version}`;
      if (!deferCacheSave) void this.saveCheckCache();
      return;
    }

    const current = await this.installed(id);
    if (current.error && !(current.source === "managed" && op.action === "rollback")) {
      throw new AgentSoftwareError(409, "invalid_installation", current.error);
    }

    if (op.action === "install") {
      if (current.source !== "missing") {
        throw new AgentSoftwareError(
          409,
          "already_installed",
          `${manifest.name} is already installed; use upgrade instead`,
        );
      }
      const plan = this.buildInstallPlan(id, op, strategy, caps, env);
      const failures: Array<{ strategy: InstallStrategy; error: unknown }> = [];
      let succeeded = false;
      for (const [idx, candidate] of plan.entries()) {
        signal.throwIfAborted();
        const prev = idx > 0 ? failures[failures.length - 1] : undefined;
        if (prev) {
          const prevReason = prev.error instanceof Error ? redact(prev.error.message) : String(prev.error);
          this.appendLog(
            id,
            state,
            `Install via ${prev.strategy} failed (${prevReason}); falling back to ${candidate}…`,
          );
          setPhase("resolving", `Retrying ${manifest.name} install via ${candidate}…`, null);
        }
        let installerStarted = false;
        let installerFinished = false;
        try {
          if (candidate === "ramulus_managed") {
            const pinnedRelease = idx === 0 ? (checkedSnapshot?.release ?? null) : null;
            await this.runManagedStage(
              id,
              state,
              pinnedRelease,
              op.version,
              current,
              env,
              signal,
              setPhase,
              applyProgress,
            );
          } else {
            await this.tools.nativeInstall(id, candidate, {
              env,
              ...(op.version ? { version: op.version } : {}),
              signal,
              callbacks: {
                onSpawn: () => {
                  installerStarted = true;
                },
                onPhase: (p, label, pct) => setPhase(p, label, pct),
                onProgress: applyProgress,
                onLog: (line) => this.appendLog(id, state, line),
              },
            });
            installerFinished = true;
            await verifyNativeBinary("install", op.version ?? null);
            this.markActivated(id);
          }
          succeeded = true;
          break;
        } catch (err) {
          // Never stack a second installer over a partial installation or
          // replay a command whose wrapper might still be running.
          if (signal.aborted || (err instanceof Error && ["TimeoutError", "AbortError"].includes(err.name))) throw err;
          if (installerFinished || (installerStarted && process.platform === "win32")) throw err;
          findAgentBinary.invalidateCache();
          if ((await this.installed(id)).source !== "missing") throw err;
          failures.push({ strategy: candidate, error: err });
        }
      }
      if (!succeeded) {
        const single = failures.length === 1 ? failures[0] : undefined;
        if (single) throw single.error;
        const summary = failures
          .map((f) => `${f.strategy}: ${f.error instanceof Error ? redact(f.error.message) : String(f.error)}`)
          .join("; ");
        throw new Error(`All install methods failed (${summary})`);
      }
      state.phase = "complete";
      state.progress = 100;
      state.downloadedBytes = null;
      state.totalBytes = null;
      state.bytesPerSecond = null;
      state.stepLabel = `${manifest.name} installed`;
      return;
    }

    if (op.action === "update") {
      if (current.source === "missing" || !current.path || !current.provenance) {
        throw new AgentSoftwareError(409, "not_installed", `${manifest.name} is not installed`);
      }
      if (current.source === "managed") {
        await this.runManagedStage(
          id,
          state,
          checkedSnapshot?.release ?? null,
          op.version,
          current,
          env,
          signal,
          setPhase,
          applyProgress,
        );
      } else {
        const log = (line: string) => this.appendLog(id, state, line);
        const recovery =
          current.provenance.kind === "native_self_managed" ? await prepareExecutableRecovery(current.path, env) : null;
        try {
          signal.throwIfAborted();
          await this.tools.nativeUpdate(id, current.path, current.provenance, {
            env,
            ...(op.version ? { version: op.version } : {}),
            signal,
            callbacks: {
              onPhase: (p, label, pct) => setPhase(p, label, pct),
              onProgress: applyProgress,
              onLog: log,
            },
          });
          await verifyNativeBinary("update", op.version ?? checkedSnapshot?.version ?? null);
        } catch (error) {
          await recovery?.recover(log);
          findAgentBinary.invalidateCache();
          throw error;
        }
        await recovery?.discard().catch(() => log("Could not remove the previous executable backup."));
        this.markActivated(id);
      }
      state.phase = "complete";
      state.progress = 100;
      state.downloadedBytes = null;
      state.totalBytes = null;
      state.bytesPerSecond = null;
      state.stepLabel = `${manifest.name} updated`;
      return;
    }

    if (op.action === "rollback") {
      if (current.source === "managed") {
        setPhase("activating", `Rolling back managed ${manifest.name}…`, 60);
        const rolled = await rollbackManagedBinary(this.root, id, op.version);
        if (manifest.command) {
          await ensureUserBinSymlink(manifest.command, rolled.path, env, current.path, join(this.root, id)).catch(
            () => undefined,
          );
        }
        this.appendLog(id, state, `Rolled back ${manifest.name} to ${rolled.version}`);
        this.markActivated(id);
        state.phase = "complete";
        state.progress = 100;
        state.stepLabel = `Rolled back to ${rolled.version}`;
        return;
      }
      if (!current.path) throw new AgentSoftwareError(409, "not_installed", `${manifest.name} is not installed`);
      await this.tools.nativeRollback(id, current.path, {
        env,
        signal,
        callbacks: {
          onPhase: (p, label, pct) => setPhase(p, label, pct),
          onProgress: applyProgress,
          onLog: (line) => this.appendLog(id, state, line),
        },
      });
      state.verifiedVersion = null;
      this.markActivated(id);
      state.phase = "complete";
      state.progress = 100;
      state.downloadedBytes = null;
      state.totalBytes = null;
      state.bytesPerSecond = null;
      state.stepLabel = `${manifest.name} rolled back`;
      return;
    }

    if (op.action === "uninstall") {
      if (current.source === "missing") {
        throw new AgentSoftwareError(409, "not_installed", `${manifest.name} is not installed`);
      }
      if (current.source === "managed") {
        setPhase("installing", `Removing Ramulus-managed ${manifest.name}…`, null);
        await removeManagedBinary(this.root, id);
        if (manifest.command) {
          await removeUserBinSymlinkIfPointingTo(manifest.command, this.root, env);
        }
        state.verifiedVersion = null;
        this.markActivated(id);
        state.phase = "complete";
        state.progress = 100;
        state.downloadedBytes = null;
        state.totalBytes = null;
        state.bytesPerSecond = null;
        state.stepLabel = `Removed managed ${manifest.name}`;
        return;
      }
      if (!current.path || !current.provenance) {
        throw new AgentSoftwareError(409, "not_installed", `${manifest.name} is not installed`);
      }
      await this.tools.nativeUninstall(id, current.path, current.provenance, {
        env,
        signal,
        callbacks: {
          onPhase: (p, label, pct) => setPhase(p, label, pct),
          onProgress: applyProgress,
          onLog: (line) => this.appendLog(id, state, line),
        },
      });
      state.verifiedVersion = null;
      this.markActivated(id);
      state.phase = "complete";
      state.progress = 100;
      state.downloadedBytes = null;
      state.totalBytes = null;
      state.bytesPerSecond = null;
      state.stepLabel = `Uninstalled ${manifest.name}`;
    }
  }

  private async runManagedStage(
    id: AgentSoftwareExecutor,
    state: State,
    checkedRelease: AgentRelease | null,
    requestedVersion: string | undefined,
    current: Installation,
    env: NodeJS.ProcessEnv,
    signal: AbortSignal,
    setPhase: (phase: AgentSoftwareStatus["phase"], stepLabel: string, progress: number | null) => void,
    applyProgress: (update: SoftwareProgressUpdate) => void,
  ): Promise<void> {
    const managedId = ManagedNpmExecutor.safeParse(id);
    if (!managedId.success || !this.tools.supported(env)) {
      throw new AgentSoftwareError(
        409,
        "software_unsupported",
        "Ramulus-managed installation is not supported on this Host platform or npm setup",
      );
    }
    setPhase("resolving", "Resolving release metadata…", null);
    const release = checkedRelease ?? (await this.tools.resolve(managedId.data, signal));
    if (requestedVersion && release.version !== requestedVersion) {
      throw new AgentSoftwareError(
        409,
        "release_check_required",
        "Check and confirm the release version to install first",
      );
    }
    if (current.source === "managed" && current.version) {
      const order = compareAgentVersions(current.version, release.version);
      if (order !== null && order >= 0) {
        throw new AgentSoftwareError(409, "no_upgrade", "Already on the latest version");
      }
    }

    signal.throwIfAborted();
    const parent = join(this.root, id);
    await mkdir(parent, { recursive: true, mode: 0o700 });
    const stage = await mkdtemp(join(parent, "version-"));
    let activated = false;
    try {
      setPhase("downloading", `Downloading and installing ${id}@${release.version}…`, null);
      this.appendLog(id, state, `Staging managed ${id}@${release.version}`);
      const binary = await this.tools.stage(
        managedId.data,
        release,
        stage,
        signal,
        () => {
          setPhase("verifying", `Verifying ${id}@${release.version} executable…`, 92);
        },
        (update) => {
          applyProgress({
            ...update,
            stepLabel: update.stepLabel ?? `Downloading and installing ${id}@${release.version}…`,
          });
        },
        env,
      );
      const selected = await this.installed(id);
      if (
        selected.source !== current.source ||
        selected.path !== current.path ||
        selected.version !== current.version
      ) {
        throw new AgentSoftwareError(
          409,
          "installation_changed",
          "Current installation location has changed; check again",
        );
      }
      signal.throwIfAborted();
      setPhase("activating", `Activating ${id}@${release.version}…`, 92);
      const entry = relative(parent, binary).split(sep).join("/");
      await recordManagedStageMeta(stage, release.version, entry);
      await publishManagedBinary(this.root, id, release.version, binary);
      activated = true;
      const cmd = getAgentManifest(id)?.command;
      if (cmd) {
        await ensureUserBinSymlink(cmd, binary, env, current.path).catch(() => undefined);
      }
      await pruneOldManagedVersions(this.root, id, 2, current.path).catch(() => undefined);
      this.markActivated(id);
    } finally {
      if (!activated) await rm(stage, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private failure(state: State, err: unknown): string {
    if (err instanceof AgentSoftwareError) return err.message;
    if (err instanceof Error && err.message) return redact(err.message);
    if (state.phase === "checking") return "Unable to fetch release version; check network and retry";
    if (state.phase === "verifying") return "Newly installed executor failed version verification";
    if (state.phase === "activating") return "Unable to activate the newly installed version";
    return "Unable to install or update executor; check network, package manager, and permissions";
  }
}
