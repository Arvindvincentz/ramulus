// Shared reactive Local Host lifecycle controller across Shell, Composer, Sidebar, Companion & Settings.
// Deduplicates concurrent status probes and in-flight 1-click starts on a per-manager bus so every
// offline surface stays truthful, synchronized, and immediately actionable (immune to effect aborts).
import type {
  LocalHostDiagnostics,
  LocalHostIssueCode,
  LocalHostOperation,
  LocalHostRecoveryRequest,
  LocalHostRecoveryResult,
  LocalHostStatus,
} from "@ramulus/host-service";
import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { formatUserError } from "../errors.ts";
import { useHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import type { WorkbenchPlatform } from "../platform.ts";
import { copyClientText } from "../platform-io.ts";
import { useShell } from "../shell/context.ts";
import { usePageHidden, useWindowInactive } from "../workbench/use-now.ts";

type LocalManager = NonNullable<WorkbenchPlatform["localHost"]>;

const BLOCKING_ISSUES = new Set<LocalHostIssueCode>([
  "port_conflict_ramulus",
  "port_conflict_foreign",
  "stale_lock",
  "cleanup_failed",
  "unresolved_operation",
  "unresponsive",
]);

interface SharedBusState {
  status: LocalHostStatus | null;
  statusLoading: boolean;
  statusError: string | null;
  statusUpdatedAt: number;
  starting: boolean;
  diagnosing: boolean;
  recovering: boolean;
  error: string | null;
  operation: LocalHostOperation | null;
}

interface ManagerBus {
  state: SharedBusState;
  listeners: Set<() => void>;
  statusInFlight: Promise<LocalHostStatus | null> | null;
  startInFlight: Promise<LocalHostOperation | null> | null;
  recoverInFlight: Promise<LocalHostRecoveryResult | null> | null;
  pollers: number;
  poll?: ReturnType<typeof setInterval>;
}

const DEFAULT_BUS_STATE: SharedBusState = {
  status: null,
  statusLoading: false,
  statusError: null,
  statusUpdatedAt: 0,
  starting: false,
  diagnosing: false,
  recovering: false,
  error: null,
  operation: null,
};
const managerBuses = new WeakMap<LocalManager, ManagerBus>();

function getBus(manager: LocalManager): ManagerBus {
  let bus = managerBuses.get(manager);
  if (!bus) {
    bus = {
      state: DEFAULT_BUS_STATE,
      listeners: new Set(),
      pollers: 0,
      statusInFlight: null,
      startInFlight: null,
      recoverInFlight: null,
    };
    managerBuses.set(manager, bus);
  }
  return bus;
}

function setBusState(manager: LocalManager, patch: Partial<SharedBusState>) {
  const bus = getBus(manager);
  bus.state = { ...bus.state, ...patch };
  for (const listener of bus.listeners) listener();
}

function fetchBusStatus(manager: LocalManager, options?: { force?: boolean; staleTimeMs?: number }): void {
  const bus = getBus(manager);
  if (bus.statusInFlight) return;
  const staleTimeMs = options?.staleTimeMs ?? 4_000;
  if (!options?.force && bus.state.status && Date.now() - bus.state.statusUpdatedAt < staleTimeMs) {
    return;
  }
  setBusState(manager, { statusLoading: true });
  const flight = manager
    .status()
    .then((next) => {
      setBusState(manager, {
        status: next,
        statusLoading: false,
        statusError: null,
        statusUpdatedAt: Date.now(),
      });
      return next;
    })
    .catch((err: unknown) => {
      setBusState(manager, {
        statusLoading: false,
        statusError: formatUserError(err),
      });
      return null;
    })
    .finally(() => {
      if (bus.statusInFlight === flight) bus.statusInFlight = null;
    });
  bus.statusInFlight = flight;
}

const noopSubscribe = () => () => {};

export interface LocalHostControlView {
  supported: boolean;
  localLive: boolean;
  status: LocalHostStatus | null;
  diagnostics: LocalHostDiagnostics | null;
  loadingStatus: boolean;
  statusError: string | null;
  starting: boolean;
  diagnosing: boolean;
  recovering: boolean;
  startError: string | null;
  activeOperation: LocalHostOperation | null;
  /** True only when the Desktop supervisor actually advertises `start` for a stopped local Host. */
  canStart: boolean;
  /** True when the shell exposes deep local Host diagnostics (`diagnose`). */
  canDiagnose: boolean;
  /** True when the shell exposes safe local Host recovery (`recover`). */
  canRecover: boolean;
  /** True when the shell can reveal local Host logs in the OS file manager. */
  canRevealLog: boolean;
  /** True when local Host cannot connect due to a port conflict, stale lock, cleanup_failed, or hung op. */
  isBlocked: boolean;
  /** A reported failure or missing runtime. A closed socket alone cannot establish a crash. */
  hasFailure: boolean;
  /** Live progress message during startup or database migration, if reported by the supervisor. */
  startingDetail: string | null;
  /** True when local Host is offline and the packaged/dev Host runtime entry is missing. */
  isRuntimeMissing: boolean;
  /** True when local Host is running in an external unmanaged process (e.g. started from CLI). */
  isUnmanagedRunning: boolean;
  /** Calm truth-aligned subtitle describing why local Host is unavailable or how to recover. */
  describeStatus: (rawError?: string | null) => string;
  /** Concise occupant detail line when a port conflict process was identified. */
  describeOccupant: () => string | null;
  startNow: (options?: { silentToast?: boolean }) => Promise<LocalHostOperation | null>;
  diagnoseNow: () => Promise<LocalHostStatus | null>;
  recoverNow: (
    request: LocalHostRecoveryRequest,
    options?: { skipConfirm?: boolean; silentToast?: boolean },
  ) => Promise<LocalHostRecoveryResult | null>;
  revealLog: () => Promise<boolean>;
  copyDiagnosticSummary: () => Promise<boolean>;
  refreshStatus: (force?: boolean) => void;
  recheckConnection: () => Promise<void>;
}

export function useLocalHostControl(options?: { enabled?: boolean }): LocalHostControlView {
  const api = useShell();
  const t = useT();
  const manager = api.platform.localHost;
  const pageHidden = usePageHidden();
  const windowInactive = useWindowInactive();
  const localState = useHostTree((s) => {
    if (!manager) return "live";
    const local = s.hostSources?.find((source) => source.local);
    const source = local ?? s;
    if (source.connection === "live") return "live";
    const error = local ? local.error : s.connectionError;
    return source.silentReconnectGrace && (!error || pageHidden || windowInactive) ? "paused" : "down";
  });
  const localLive = localState === "live";
  const enabled = Boolean(manager) && localState !== "paused" && (options?.enabled ?? true);

  const subscribe = useCallback(
    (listener: () => void) => {
      if (!manager) return () => {};
      const bus = getBus(manager);
      bus.listeners.add(listener);
      return () => {
        bus.listeners.delete(listener);
      };
    },
    [manager],
  );

  const getSnapshot = useCallback(() => (manager ? getBus(manager).state : DEFAULT_BUS_STATE), [manager]);
  const getServerSnapshot = useCallback(() => DEFAULT_BUS_STATE, []);

  const shared = useSyncExternalStore(manager ? subscribe : noopSubscribe, getSnapshot, getServerSnapshot);

  // Trigger non-abortable single-flight status fetch when enabled (or when stale).
  const staleTimeMs = localLive ? 15_000 : 4_000;
  useEffect(() => {
    if (!enabled || !manager) return;
    fetchBusStatus(manager, { staleTimeMs });
  }, [enabled, manager, staleTimeMs]);

  // Force-refresh local service status whenever local Host connection transitions (live <-> offline).
  const prevLiveRef = useRef(localLive);
  useEffect(() => {
    if (!manager) return;
    if (enabled && prevLiveRef.current !== localLive) fetchBusStatus(manager, { force: true });
    if (enabled || localLive) prevLiveRef.current = localLive;
  }, [enabled, localLive, manager]);

  // A working stream supersedes the previous outage. Never present an old
  // failed start or conflict while waiting for the next supervisor sample.
  useEffect(() => {
    if (!manager || !localLive) return;
    const { status, error } = getBus(manager).state;
    if (status && status.state !== "running" && status.state !== "starting" && status.operation?.settled !== false) {
      setBusState(manager, { status: null, statusUpdatedAt: 0, statusError: null, error: null });
    } else if (error) {
      setBusState(manager, { error: null });
    }
  }, [localLive, manager]);

  // A paused renderer has no evidence of a service failure. A cached failure
  // from a previous launch must not appear while the event stream reopens.
  const status = localState === "paused" ? null : shared.status;
  const diagnostics = status?.diagnostics ?? null;
  const loadingStatus = enabled && !status && shared.statusLoading;
  const starting = shared.starting || status?.state === "starting";
  const diagnosing = shared.diagnosing;
  const recovering = shared.recovering;
  const canStart = Boolean(manager && !localLive && status?.actions.includes("start"));
  const canDiagnose = Boolean(manager?.diagnose);
  const canRecover = Boolean(manager?.recover);
  const canRevealLog = Boolean(manager?.revealLog);
  const isRuntimeMissing = Boolean(
    manager && !localLive && status && !status.candidate && !status.actions.includes("start"),
  );
  const isBlocked = Boolean(
    manager &&
      !localLive &&
      !starting &&
      !isRuntimeMissing &&
      status &&
      (BLOCKING_ISSUES.has(diagnostics?.issue ?? "none") ||
        status.state === "unconfirmed" ||
        status.state === "cleanup_failed"),
  );
  const isUnmanagedRunning = Boolean(manager && status?.state === "running" && status.actions.length === 0);
  const hasFailure = Boolean(
    manager &&
      !localLive &&
      !starting &&
      status &&
      status.state !== "running" &&
      (isRuntimeMissing ||
        Boolean(shared.error) ||
        status.operation?.outcome === "failed" ||
        (status.operation?.settled && status.operation.outcome === "unknown") ||
        Boolean(status.autoUpgrade?.failedRevision)),
  );
  const activeOperation =
    status?.operation && (!shared.operation || status.operation.updatedAt >= shared.operation.updatedAt)
      ? status.operation
      : shared.operation;
  const activeStartingStep = activeOperation?.steps.find((step) => step.state === "starting" && step.message);
  const startingDetail = starting && activeStartingStep?.message ? activeStartingStep.message : null;
  const operationInFlight = Boolean(status?.operation && !status.operation.settled);

  // Poll live status while startup/migration or an unsettled supervisor operation is in progress
  // so progress updates smoothly and failure/recovery reflects immediately without manual refresh.
  useEffect(() => {
    if (!enabled || !manager || shared.starting) return;
    if (!starting && !operationInFlight) return;
    const bus = getBus(manager);
    if (++bus.pollers === 1) bus.poll = setInterval(() => fetchBusStatus(manager, { force: true }), 1200);
    return () => {
      if (--bus.pollers === 0) {
        clearInterval(bus.poll);
        delete bus.poll;
      }
    };
  }, [enabled, shared.starting, manager, operationInFlight, starting]);

  const refreshStatus = useCallback(
    (force = true) => {
      if (!manager) return;
      setBusState(manager, { error: null });
      fetchBusStatus(manager, { force });
    },
    [manager],
  );

  const diagnoseNow = useCallback(async (): Promise<LocalHostStatus | null> => {
    if (!manager) return null;
    setBusState(manager, { diagnosing: true, error: null });
    try {
      const next = manager.diagnose ? await manager.diagnose() : await manager.status();
      setBusState(manager, {
        status: next,
        statusLoading: false,
        statusError: null,
        statusUpdatedAt: Date.now(),
      });
      return next;
    } catch (err) {
      const friendly = formatUserError(err, t);
      setBusState(manager, { statusError: friendly });
      return null;
    } finally {
      setBusState(manager, { diagnosing: false });
    }
  }, [manager, t]);

  const recheckConnection = useCallback(async () => {
    if (api.host.directory) {
      await api.host.directory.recheck("local", { reason: "manual" });
    } else {
      await api.host.recheck?.();
    }
    if (manager) {
      if (manager.diagnose && !localLive) {
        await diagnoseNow();
      } else {
        fetchBusStatus(manager, { force: true });
      }
    }
  }, [api.host, diagnoseNow, localLive, manager]);

  const startNow = useCallback(
    async (opts?: { silentToast?: boolean }): Promise<LocalHostOperation | null> => {
      if (!manager) return null;
      const bus = getBus(manager);
      if (bus.startInFlight) return bus.startInFlight;
      const run = (async () => {
        setBusState(manager, { starting: true, error: null });
        try {
          const review = await manager.review("start");
          let op: LocalHostOperation;
          try {
            op = await manager.apply(review);
          } catch (applyErr) {
            const recovered = await manager.operation(review.id).catch(() => null);
            if (!recovered) throw applyErr;
            op = recovered;
          }
          setBusState(manager, { operation: op });

          const pollStart = Date.now();
          let deadline = pollStart + 35_000;
          const isMigratingOp = (candidate: LocalHostOperation) =>
            candidate.steps.some(
              (step) =>
                step.state === "starting" &&
                Boolean(step.migration || (step.message && /migrat|backup/i.test(step.message))),
            );
          if (isMigratingOp(op)) deadline = Math.max(deadline, pollStart + 310_000);
          while (!op.settled && Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 600));
            const next = await manager.operation(op.id).catch(() => null);
            if (next) {
              op = next;
              if (isMigratingOp(op)) deadline = Math.max(deadline, pollStart + 310_000);
              setBusState(manager, { operation: op });
            }
          }

          if (op.outcome === "failed") {
            const stepMsg = op.steps.find((s) => s.state === "failed" && s.message)?.message;
            const issue = op.steps.find((step) => step.failure)?.failure;
            const friendly = issue
              ? t(issue === "storage_full" ? "host.freeSpace" : "host.checkData")
              : formatUserError(stepMsg ?? t("host.err.exitedBeforeReady"), t);
            setBusState(manager, { error: friendly });
            if (!opts?.silentToast) api.overlays.toast(friendly, { kind: "err" });
          } else {
            if (api.host.directory) {
              await api.host.directory.recheck("local", { reason: "manual" });
            } else {
              await api.host.recheck?.();
            }
            if (op.outcome === "complete" && !opts?.silentToast) {
              api.overlays.toast(t("host.quickStartDone"), { kind: "ok" });
            }
          }
          fetchBusStatus(manager, { force: true });
          return op;
        } catch (err) {
          const friendly = formatUserError(err, t);
          setBusState(manager, { error: friendly });
          if (!opts?.silentToast) api.overlays.toast(friendly, { kind: "err" });
          fetchBusStatus(manager, { force: true });
          return null;
        } finally {
          bus.startInFlight = null;
          setBusState(manager, { starting: false });
        }
      })();
      bus.startInFlight = run;
      return run;
    },
    [api.host, api.overlays, manager, t],
  );

  const recoverNow = useCallback(
    async (
      req: LocalHostRecoveryRequest,
      opts?: { skipConfirm?: boolean; silentToast?: boolean },
    ): Promise<LocalHostRecoveryResult | null> => {
      if (!manager?.recover) return null;
      const bus = getBus(manager);
      if (bus.recoverInFlight) return bus.recoverInFlight;

      const curStatus = bus.state.status;
      const curDiag = curStatus?.diagnostics ?? null;
      if (!opts?.skipConfirm) {
        if (req.strategy === "takeover_port") {
          const occ = curDiag?.occupant;
          const ok = await api.overlays.confirm({
            title: t("host.diag.takeoverConfirmTitle"),
            body: t("host.diag.takeoverConfirmBody", {
              pid: req.expectedPid ?? occ?.supervisorPid ?? occ?.pid ?? "—",
              target: occ?.ramulusHome ?? occ?.processName ?? "Ramulus Host",
              port: curDiag?.port ?? 4317,
            }),
            ok: t("host.diag.takeoverConfirmOk"),
            danger: true,
          });
          if (!ok) return null;
        } else if (
          req.strategy === "reset_and_start" &&
          (curDiag?.issue === "cleanup_failed" || curDiag?.issue === "unresolved_operation")
        ) {
          const ok = await api.overlays.confirm({
            title: t("host.diag.resetConfirmTitle"),
            body: t("host.diag.resetConfirmBody", { home: curStatus?.home ?? "~/.ramulus" }),
            ok: t("host.diag.resetConfirmOk"),
            danger: true,
          });
          if (!ok) return null;
        }
      }

      const run = (async () => {
        setBusState(manager, { recovering: true, error: null });
        try {
          if (!manager.recover) return null;
          const result = await manager.recover(req);
          setBusState(manager, {
            status: result.status,
            statusUpdatedAt: Date.now(),
            statusError: null,
            operation: result.operation ?? bus.state.operation,
            error: result.ok
              ? null
              : formatUserError(result.message ?? result.status.message ?? t("host.err.recoveryFailed"), t),
          });
          if (result.ok) {
            if (api.host.directory) {
              await api.host.directory.recheck("local", { reason: "manual" });
            } else {
              await api.host.recheck?.({ resetBackoff: true });
            }
            if (!opts?.silentToast) {
              api.overlays.toast(
                result.baseUrl !== result.previousBaseUrl
                  ? t("host.diag.recovered", { baseUrl: result.baseUrl })
                  : t("host.diag.recoveredShort"),
                { kind: "ok" },
              );
            }
          } else if (!opts?.silentToast) {
            const msg = formatUserError(result.message ?? result.status.message ?? t("host.err.recoveryFailed"), t);
            api.overlays.toast(msg, { kind: "err" });
          }
          return result;
        } catch (err) {
          const friendly = formatUserError(err, t);
          setBusState(manager, { error: friendly });
          if (!opts?.silentToast) api.overlays.toast(friendly, { kind: "err" });
          fetchBusStatus(manager, { force: true });
          return null;
        } finally {
          bus.recoverInFlight = null;
          setBusState(manager, { recovering: false });
        }
      })();
      bus.recoverInFlight = run;
      return run;
    },
    [api.host, api.overlays, manager, t],
  );

  const revealLog = useCallback(async (): Promise<boolean> => {
    if (!manager?.revealLog) return false;
    try {
      return await manager.revealLog();
    } catch {
      return false;
    }
  }, [manager]);

  const describeOccupant = useCallback((): string | null => {
    const occ = diagnostics?.occupant;
    if (!occ) return null;
    if (occ.isRamulusHost && occ.ramulusHome) {
      return t("host.diag.occupantRamulus", {
        name: occ.processName,
        pid: occ.pid,
        home: occ.ramulusHome,
      });
    }
    return t("host.diag.occupantGeneric", { name: occ.processName, pid: occ.pid });
  }, [diagnostics, t]);

  const copyDiagnosticSummary = useCallback(async (): Promise<boolean> => {
    const s = status;
    const d = diagnostics;
    const lines = [
      "Ramulus Local Host Diagnostics",
      `Time: ${new Date().toISOString()}`,
      `State: ${s?.state ?? "unknown"} · Connection: ${s?.connection ?? "unknown"} · Startup: ${s?.startup ?? "unknown"}`,
      `Home: ${s?.home ?? "—"}`,
      `Base URL: ${s?.baseUrl ?? "—"}`,
      ...(d
        ? [
            `Issue: ${d.issue}${d.portPinnedByEnv ? " (port pinned by env)" : ""}`,
            ...(d.autoFallbackFromPort != null ? [`Auto-fallback from port: ${d.autoFallbackFromPort}`] : []),
            ...(d.occupant
              ? [
                  `Occupant: ${d.occupant.processName} (PID ${d.occupant.pid}${d.occupant.supervisorPid ? `, supervisor ${d.occupant.supervisorPid}` : ""})${d.occupant.isRamulusHost ? " [Ramulus Host]" : ""}${d.occupant.ramulusHome ? ` home=${d.occupant.ramulusHome}` : ""}`,
                ]
              : []),
            ...(d.suggestedPort != null ? [`Suggested free port: ${d.suggestedPort}`] : []),
            ...(d.summary ? [`Summary: ${d.summary}`] : []),
            ...(d.recentLogs.length > 0 ? ["Recent logs (redacted):", ...d.recentLogs] : []),
          ]
        : []),
    ];
    const ok = await copyClientText(lines.join("\n"), api.platform);
    if (ok) api.overlays.toast(t("host.diag.copied"), { kind: "ok" });
    return ok;
  }, [api.overlays, api.platform, diagnostics, status, t]);

  const storageIssue =
    !localLive && !starting
      ? status?.operation?.steps.find((step) => step.state === "failed" || step.state === "unresolved")?.failure
      : undefined;
  const describeStatus = useCallback(
    (rawError?: string | null): string => {
      if (recovering) return t("host.diag.recovering");
      if (starting) return t("host.preparingWorkspace");
      if (storageIssue) return t(storageIssue === "storage_full" ? "host.noSpace" : "host.checkData");
      if (loadingStatus) return t("host.checking");
      if (shared.error) return shared.error;
      if (diagnostics) {
        switch (diagnostics.issue) {
          case "port_conflict_ramulus":
            return t("host.diag.issue.port_conflict_ramulus", { port: diagnostics.port });
          case "port_conflict_foreign":
            return t("host.diag.issue.port_conflict_foreign", { port: diagnostics.port });
          case "stale_lock":
            return t("host.diag.issue.stale_lock");
          case "cleanup_failed":
            return t("host.diag.issue.cleanup_failed");
          case "unresolved_operation":
            return t("host.diag.issue.unresolved_operation");
          case "unresponsive":
            return t("host.diag.issue.unresponsive", { port: diagnostics.port });
          case "build_outdated":
            return t("host.diag.issue.build_outdated");
          default:
            break;
        }
      }
      const failedStepMsg =
        status?.operation?.outcome === "failed"
          ? status.operation.steps.find((s) => s.state === "failed" && s.message)?.message
          : status?.operation?.outcome === "unknown"
            ? status.operation.steps.find((s) => s.state === "unresolved" && s.message)?.message
            : null;
      if (failedStepMsg) return formatUserError(failedStepMsg, t);
      if (status?.autoUpgrade?.failedRevision && status.autoUpgrade.failedMessage) {
        return formatUserError(status.autoUpgrade.failedMessage, t);
      }
      if (isRuntimeMissing) return t("host.runtimeMissingHint");
      if (canStart) return t("host.stoppedHint");
      if (status?.state === "unconfirmed") {
        return status.message ? formatUserError(status.message, t) : t("host.unconfirmedHint");
      }
      if (status?.state === "cleanup_failed") {
        return formatUserError(status.message ?? t("host.err.resourcesNotClosed"), t);
      }
      return rawError ? formatUserError(rawError, t) : t("err.localHostUnavailable");
    },
    [
      canStart,
      diagnostics,
      isRuntimeMissing,
      loadingStatus,
      recovering,
      shared.error,
      starting,
      storageIssue,
      status,
      t,
    ],
  );

  return useMemo(
    () => ({
      supported: Boolean(manager),
      localLive,
      status,
      diagnostics,
      loadingStatus,
      statusError: shared.statusError,
      starting,
      diagnosing,
      recovering,
      startError: shared.error,
      activeOperation,
      canStart,
      canDiagnose,
      canRecover,
      canRevealLog,
      isBlocked,
      hasFailure,
      startingDetail,
      isRuntimeMissing,
      isUnmanagedRunning,
      describeStatus,
      describeOccupant,
      startNow,
      diagnoseNow,
      recoverNow,
      revealLog,
      copyDiagnosticSummary,
      refreshStatus,
      recheckConnection,
    }),
    [
      activeOperation,
      canDiagnose,
      canRecover,
      canRevealLog,
      canStart,
      copyDiagnosticSummary,
      describeOccupant,
      describeStatus,
      diagnoseNow,
      diagnosing,
      diagnostics,
      hasFailure,
      isBlocked,
      isRuntimeMissing,
      isUnmanagedRunning,
      loadingStatus,
      localLive,
      manager,
      recheckConnection,
      recoverNow,
      recovering,
      refreshStatus,
      revealLog,
      shared.error,
      shared.statusError,
      startNow,
      starting,
      startingDetail,
      status,
    ],
  );
}
