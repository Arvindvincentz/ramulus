import "./local-host.css";
import type {
  LocalHostAction,
  LocalHostActiveAgent,
  LocalHostOperation,
  LocalHostRecoveryOption,
  LocalHostReview,
  LocalHostStep,
} from "@ramulus/host-service";
import { useCallback, useEffect, useRef, useState } from "react";
import { formatUserError } from "../../errors.ts";
import { useLocalHostControl } from "../../host/use-local-host.ts";
import { useLocale, useT } from "../../i18n.tsx";
import { BrandMark, Icon } from "../../icons.tsx";
import type { WorkbenchPlatform } from "../../platform.ts";
import { copyClientText } from "../../platform-io.ts";
import { useShell } from "../../shell/context.ts";
import { Disclosure } from "../../ui/Disclosure.tsx";
import {
  WizardFooter,
  WizardHead,
  WizardOptionCard,
  WizardOptionGroup,
  WizardToggleList,
  WizardToggleRow,
} from "../../ui/Wizard.tsx";
import { HostMaintenanceCard, type MaintenanceActivity, type MaintenanceConnection } from "./HostMaintenanceCard.tsx";

type Manager = NonNullable<WorkbenchPlatform["localHost"]>;

const stepTone: Record<LocalHostStep["state"], string> = {
  not_requested: "",
  acknowledged: "run",
  starting: "run",
  stopping: "run",
  closed: "ok",
  ready: "ok",
  failed: "err",
  unresolved: "att",
};

const outcomeTone: Record<LocalHostOperation["outcome"], string> = {
  pending: "run",
  complete: "ok",
  failed: "err",
  unknown: "att",
};

function shortId(id: string): string {
  const uuidMatch = /^([0-9a-f]{8})-[0-9a-f]{4}-/i.exec(id);
  if (uuidMatch?.[1]) return uuidMatch[1];
  if (id.length > 14) return `${id.slice(0, 8)}…${id.slice(-4)}`;
  return id;
}

function formatClockTime(ts: number | null | undefined, locale?: string): string | null {
  if (typeof ts !== "number" || !Number.isFinite(ts) || ts <= 0) return null;
  try {
    return new Date(ts).toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  } catch {
    return null;
  }
}

function CopyChip({
  value,
  display,
  label,
  variant = "chip",
  className = "",
}: {
  value: string;
  display?: string | undefined;
  label: string;
  variant?: "chip" | "inline" | "value";
  className?: string;
}) {
  const api = useShell();
  const t = useT();
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    },
    [],
  );

  const onCopy = () => {
    void copyClientText(value, api.platform).then((ok) => {
      if (!ok) return;
      setCopied(true);
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setCopied(false), 1500);
      api.overlays.toast(t("set.copied"), { kind: "ok" });
    });
  };

  return (
    <button
      type="button"
      className={`local-host-copy is-${variant}${copied ? " is-copied" : ""}${className ? ` ${className}` : ""}`}
      title={value}
      aria-label={label}
      data-tip={copied ? t("set.copied") : label}
      onClick={onCopy}
    >
      <code className="local-host-copy-text">{display ?? value}</code>
      <Icon name={copied ? "check" : "copy"} cls="xs local-host-copy-ic" />
    </button>
  );
}

function ActiveAgentList({ agents }: { agents?: LocalHostActiveAgent[] | undefined }) {
  const t = useT();
  if (!agents || agents.length === 0) return null;
  return (
    <section className="local-host-active-list" aria-label={t("host.activeAgentsHeading")}>
      <span className="local-host-active-head">{t("host.activeAgentsHeading")}</span>
      <ul>
        {agents.map((ag) => (
          <li key={ag.id}>
            <span className="local-host-active-dot" data-state={ag.state} aria-hidden="true" />
            <span className="local-host-active-exec">{ag.executor}</span>
            <span className="local-host-active-title ell">{ag.title || ag.id}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

function Review({ review }: { review: LocalHostReview }) {
  const t = useT();
  const { action, target, impact } = review;
  const build = action === "stop" ? null : target.candidate;
  return (
    <div className="local-host-review">
      <Disclosure variant="pill" summary={t("host.serviceDetails")}>
        <div className="local-host-card">
          <dl className="set-facts">
            <div>
              <dt>{t("host.localService")}</dt>
              <dd>
                <code>{target.home}</code>
              </dd>
            </div>
            <div>
              <dt>{t("host.instance")}</dt>
              <dd>{target.instance ? <code>{target.instance.id}</code> : t("host.noInstance")}</dd>
            </div>
            {target.instance && (
              <div>
                <dt>{t("host.version")}</dt>
                <dd>{target.instance.version}</dd>
              </div>
            )}
            {build && (
              <div>
                <dt>{t("host.reviewBuild")}</dt>
                <dd className="local-host-build">
                  <code>{build.entry}</code>
                  <code>{build.revision}</code>
                </dd>
              </div>
            )}
          </dl>
        </div>
      </Disclosure>
      {action !== "start" && (
        <>
          <p>{t("host.impact", { active: impact.activeAgents ?? "—", pending: impact.pendingAgents ?? "—" })}</p>
          <ActiveAgentList agents={impact.activeAgentSummaries} />
          <div className="svc-banner">
            <Icon name="info" cls="sm" />
            <span>{t("host.impactPartial")}</span>
          </div>
        </>
      )}
      <p>{t(`host.reviewEffect.${action}`)}</p>
    </div>
  );
}

function RestartModeDialog({
  review,
  onPick,
  onCancel,
  onDismiss,
}: {
  review: LocalHostReview;
  onPick: (mode: "idle" | "now") => void;
  onCancel: () => void;
  onDismiss: () => void;
}) {
  const t = useT();
  const [mode, setMode] = useState<"idle" | "now">("idle");
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;
  useEffect(() => () => onDismissRef.current(), []);
  const { impact } = review;
  return (
    <div className="wiz-form">
      <div className="wiz-body local-host-restart-choice">
        <WizardHead title={t("host.restartModeTitle")} sub={t("host.restartModeSub")} />
        <p className="local-host-restart-impact">
          {t("host.impact", { active: impact.activeAgents ?? "—", pending: impact.pendingAgents ?? "—" })}
        </p>
        <ActiveAgentList agents={impact.activeAgentSummaries} />
        <WizardOptionGroup mode="radio" label={t("host.restartModeTitle")}>
          <WizardOptionCard
            selected={mode === "idle"}
            onSelect={() => setMode("idle")}
            icon="clock"
            title={t("host.restartWhenIdle")}
            badge={t("auth.recommended")}
            description={t("host.restartWhenIdleDesc")}
          />
          <WizardOptionCard
            selected={mode === "now"}
            onSelect={() => setMode("now")}
            icon="reload"
            title={t("host.restartNow")}
            description={t("host.restartNowDesc")}
          />
        </WizardOptionGroup>
      </div>
      <WizardFooter
        onCancel={onCancel}
        primaryLabel={t(mode === "now" ? "host.restartNow" : "host.restartWhenIdle")}
        primaryType="button"
        onPrimary={() => onPick(mode)}
      />
    </div>
  );
}

function OperationTimeline({ operation }: { operation: LocalHostOperation }) {
  const t = useT();
  const multiStep = operation.steps.length > 1;
  return (
    <ol className={`tl local-host-tl${multiStep ? " is-multi" : ""}`}>
      {operation.steps.map((step) => {
        const label =
          operation.action === "restart"
            ? step.action === "stop"
              ? "host.step.stopOriginal"
              : "host.step.startReplacement"
            : (`host.action.${step.action}` as const);
        const tone = stepTone[step.state];
        return (
          <li className={tone} key={step.action}>
            <i aria-hidden="true" />
            <div className="local-host-tl-body">
              <div className="local-host-tl-head">
                <b>{t(label)}</b>
                <span className={`set-status ${tone}`}>{t(`host.step.${step.state}`)}</span>
                {step.instanceId && (
                  <CopyChip
                    value={step.instanceId}
                    display={shortId(step.instanceId)}
                    label={t("host.copyId")}
                    className="local-host-tl-id"
                  />
                )}
              </div>
              {(step.state === "failed" || step.state === "unresolved") && step.message && (
                <span className="set-sub local-host-tl-msg is-err">{formatUserError(step.message, t)}</span>
              )}
              {step.migration && (
                <span className="set-sub local-host-tl-msg">
                  {step.migration.phase === "backup"
                    ? t("host.backingUp")
                    : step.migration.phase === "verifying"
                      ? t("host.verifyingData")
                      : t("host.stepsDone", { done: step.migration.completed, total: step.migration.total })}
                </span>
              )}
            </div>
          </li>
        );
      })}
    </ol>
  );
}

function OriginalOperation({ manager, id }: { manager: Manager; id: string }) {
  const t = useT();
  const [result, setResult] = useState<LocalHostOperation | null>();
  const [error, setError] = useState("");
  useEffect(() => {
    let mounted = true;
    void manager
      .operation(id)
      .then((receipt) => {
        if (mounted) setResult(receipt);
      })
      .catch((error: unknown) => {
        if (mounted) setError(formatUserError(error, t));
      });
    return () => {
      mounted = false;
    };
  }, [id, manager, t]);
  const locale = useLocale();
  const updatedTime = result ? formatClockTime(result.updatedAt, locale) : null;
  return (
    <div className="local-host-original" role="status">
      {result ? (
        <>
          <div className="local-host-original-head">
            <b>{t(`host.action.${result.action}`)}</b>
            <span className={`set-status ${outcomeTone[result.outcome]}`}>{t(`host.operation.${result.outcome}`)}</span>
            {updatedTime && <span className="local-host-op-time local-host-tabular">{updatedTime}</span>}
          </div>
          <div className="local-host-card">
            <div className="local-host-original-tl">
              <OperationTimeline operation={result} />
            </div>
          </div>
        </>
      ) : (
        <p>{error || t(result === null ? "host.receiptNotFound" : "host.operation.pending")}</p>
      )}
    </div>
  );
}

export function LocalHostCard({ manager, maintenance }: { manager: Manager; maintenance?: MaintenanceConnection }) {
  const api = useShell();
  const t = useT();
  const ctrl = useLocalHostControl();
  const status = ctrl.status ?? undefined;
  const [operation, setOperation] = useState<LocalHostOperation | null>(() => ctrl.activeOperation);
  const [dismissedId, setDismissedId] = useState<string | null>(null);
  const [opExpandedId, setOpExpandedId] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [activity, setActivity] = useState<MaintenanceActivity>({ id: null, tracking: false });
  const [rechecking, setRechecking] = useState(false);
  const [diagPanelOpen, setDiagPanelOpen] = useState(false);
  const [actionError, setActionError] = useState("");
  const [autoUpgradeEnabled, setAutoUpgradeEnabled] = useState<boolean>(true);
  const [silentPatches, setSilentPatches] = useState<boolean>();
  const [autoUpgradeLoaded, setAutoUpgradeLoaded] = useState(false);
  const [savingAutoUpgrade, setSavingAutoUpgrade] = useState(false);
  const mountedRef = useRef(true);
  const describe = (err: unknown) => formatUserError(err, t);
  const desktop = api.platform.desktop;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!desktop) return;
    let alive = true;
    void desktop
      .getPreferences()
      .then((prefs) => {
        if (!alive) return;
        setAutoUpgradeEnabled(prefs.autoUpgradeLocalHost !== false);
        setSilentPatches(prefs.silentHostPatches);
        setAutoUpgradeLoaded(true);
      })
      .catch(() => {
        if (alive) setAutoUpgradeLoaded(true);
      });
    return () => {
      alive = false;
    };
  }, [desktop]);

  const toggleAutoUpgrade = async (checked: boolean, patches = false) => {
    if (!desktop || savingAutoUpgrade) return;
    setSavingAutoUpgrade(true);
    try {
      const res = await desktop.setPreferences(
        patches ? { silentHostPatches: checked } : { autoUpgradeLocalHost: checked },
      );
      if (mountedRef.current) {
        setAutoUpgradeEnabled(res.prefs.autoUpgradeLocalHost !== false);
        if (silentPatches !== undefined) setSilentPatches(res.prefs.silentHostPatches === true);
      }
      if (checked && !patches) ctrl.refreshStatus(true);
    } catch (err) {
      if (mountedRef.current) {
        api.overlays.toast(formatUserError(err, t), { kind: "err" });
      }
    } finally {
      if (mountedRef.current) setSavingAutoUpgrade(false);
    }
  };

  useEffect(() => {
    const observedOp = ctrl.activeOperation;
    if (!observedOp) return;
    setOperation((current) => {
      if (!current || current.id !== observedOp.id || observedOp.settled || !current.settled) {
        return observedOp;
      }
      return current;
    });
  }, [ctrl.activeOperation]);

  const refresh = useCallback(async () => {
    setActionError("");
    setRechecking(true);
    try {
      await ctrl.recheckConnection();
    } finally {
      if (mountedRef.current) setRechecking(false);
    }
  }, [ctrl]);

  const { refreshStatus } = ctrl;
  const tracking = useRef(false);
  useEffect(() => {
    if (tracking.current && !activity.tracking) refreshStatus(true);
    tracking.current = activity.tracking;
  }, [activity.tracking, refreshStatus]);
  const activeOperationId = operation && !operation.settled ? operation.id : null;
  useEffect(() => {
    if (!activeOperationId || activeOperationId === ctrl.status?.operation?.id) return;
    let mounted = true;
    const timer = setInterval(() => {
      void manager
        .operation(activeOperationId)
        .then((next) => {
          if (!mounted) return;
          if (next) setOperation(next);
          if (next?.settled) refreshStatus(true);
        })
        .catch(() => {});
    }, 600);
    return () => {
      mounted = false;
      clearInterval(timer);
    };
  }, [activeOperationId, manager, refreshStatus, ctrl.status?.operation?.id]);

  // A reviewed update has its own cancellable wait and receipt. The service also reports the
  // underlying restart with the same ID, which must not offer a second "restart now" action.
  const deferredRestart = status?.deferredRestart?.id === activity.id ? null : (status?.deferredRestart ?? null);
  const deferredRestartId = deferredRestart?.id ?? null;
  useEffect(() => {
    if (!deferredRestartId) return;
    const timer = setInterval(() => {
      refreshStatus(true);
    }, 1200);
    return () => {
      clearInterval(timer);
    };
  }, [deferredRestartId, refreshStatus]);

  const chooseRestartMode = useCallback(
    (review: LocalHostReview): Promise<"idle" | "now" | null> =>
      new Promise((resolve) => {
        let settled = false;
        const finish = (choice: "idle" | "now" | null) => {
          if (settled) return;
          settled = true;
          resolve(choice);
        };
        api.overlays.dialog(
          (close) => (
            <RestartModeDialog
              review={review}
              onPick={(mode) => {
                finish(mode);
                close();
              }}
              onCancel={() => {
                finish(null);
                close();
              }}
              onDismiss={() => finish(null)}
            />
          ),
          {
            title: t("host.review", { action: t("host.action.restart") }),
            cls: "wiz",
          },
        );
      }),
    [api.overlays, t],
  );

  async function scheduleIdleRestart(reason: "build_outdated" | "operator") {
    if (!manager.deferRestart) {
      await act("restart");
      return;
    }
    setActionError("");
    setPending(true);
    try {
      const result = await manager.deferRestart({ reason });
      if (!mountedRef.current) return;
      if (result.mode === "immediate" && result.operation) {
        setOperation(result.operation);
      } else if (result.mode === "skipped") {
        api.overlays.toast(t("host.deferredSkipped"), { kind: "info" });
      } else {
        api.overlays.toast(t("host.deferredScheduled"), { kind: "ok" });
      }
      ctrl.refreshStatus(true);
    } catch (error) {
      if (mountedRef.current) setActionError(describe(error));
    } finally {
      if (mountedRef.current) setPending(false);
    }
  }

  async function cancelIdleRestart() {
    if (!manager.cancelDeferredRestart) return;
    setActionError("");
    setPending(true);
    try {
      await manager.cancelDeferredRestart();
      if (!mountedRef.current) return;
      api.overlays.toast(t("host.deferredCancelled"), { kind: "info" });
      ctrl.refreshStatus(true);
    } catch (error) {
      if (mountedRef.current) setActionError(describe(error));
    } finally {
      if (mountedRef.current) setPending(false);
    }
  }

  async function act(action: LocalHostAction, options?: { forceImmediate?: boolean }) {
    setActionError("");
    // Starting a stopped local Host is safe & reversible: execute in 1 click without a blocking confirm modal.
    if (action === "start") {
      setPending(true);
      try {
        const op = await ctrl.startNow({ silentToast: operation?.steps.some((step) => step.failure) ?? false });
        if (mountedRef.current && op) setOperation(op);
      } finally {
        if (mountedRef.current) setPending(false);
      }
      return;
    }

    // Stop and restart can interrupt active Agents: keep the full impact Review confirmation dialog.
    setPending(true);
    try {
      const review = await manager.review(action);
      if (!mountedRef.current) return;
      const hasActive =
        (review.impact.activeAgents ?? 0) > 0 ||
        (review.impact.pendingAgents ?? 0) > 0 ||
        (review.impact.busyJobs ?? 0) > 0;
      if (action === "restart" && hasActive && !options?.forceImmediate && manager.deferRestart) {
        const choice = await chooseRestartMode(review);
        if (!choice) return;
        if (choice === "idle") {
          const result = await manager.deferRestart({
            reason: ctrl.diagnostics?.buildOutdated ? "build_outdated" : "operator",
          });
          if (result.mode === "immediate" && result.operation) {
            if (mountedRef.current) setOperation(result.operation);
          } else {
            api.overlays.toast(t("host.deferredScheduled"), { kind: "ok" });
          }
          ctrl.refreshStatus(true);
          return;
        }
      } else {
        const ok = await api.overlays.confirm({
          title: t("host.review", { action: t(`host.action.${action}`) }),
          body: <Review review={review} />,
          ok: t("host.reviewConfirm"),
          danger: true,
        });
        if (!ok || !mountedRef.current) return;
      }
      try {
        const applied = await manager.apply(review);
        if (mountedRef.current) setOperation(applied);
      } catch (error) {
        const original = await manager.operation(review.id).catch(() => null);
        if (!original) throw error;
        if (mountedRef.current) setOperation(original);
      }
      if (mountedRef.current) ctrl.refreshStatus(true);
    } catch (error) {
      if (mountedRef.current) setActionError(describe(error));
    } finally {
      if (mountedRef.current) setPending(false);
    }
  }

  const error = actionError || ctrl.startError || ctrl.statusError || "";

  function inspect(id: string) {
    api.overlays.dialog(() => <OriginalOperation manager={manager} id={id} />, {
      title: t("host.operation"),
      sub: (
        <span className="local-host-original-sub">
          <CopyChip value={id} display={shortId(id)} label={t("host.copyId")} />
          <span>{t("host.operationReadOnly")}</span>
        </span>
      ),
      foot: (close) => (
        <>
          <span className="sp" />
          <button type="button" className="btn" onClick={close}>
            {t("common.close")}
          </button>
        </>
      ),
    });
  }

  const localBusy = pending || ctrl.starting || ctrl.recovering || operation?.settled === false;
  const busy = localBusy || activity.tracking;
  const managed = status?.state === "running" && status.instance?.managed;
  // A restart requested by another client temporarily suppresses startup while stopping the old Host.
  const restarting =
    status?.operation?.action === "restart" && !status.operation.settled && status.instance?.managed !== false;
  // During handoff the service probe can still report an absent process when the maintenance
  // endpoint has already authenticated the new Host. Keep its receipt mounted across that gap.
  const keepReceipt =
    activity.id &&
    status?.startup !== "suppressed" &&
    (status?.state === "starting" ||
      status?.state === "stopping" ||
      status?.state === "unconfirmed" ||
      !status?.instance);
  const actions = status?.actions ?? [];
  const diagnostics = ctrl.diagnostics;
  const occupantLine = ctrl.describeOccupant();
  const hasAutoFallback = Boolean(
    diagnostics && diagnostics.autoFallbackFromPort != null && diagnostics.autoFallbackFromPort !== diagnostics.port,
  );
  const autoShowDiagnostics = Boolean(
    diagnostics &&
      (hasAutoFallback ||
        (diagnostics.issue !== "none" &&
          (diagnostics.issue !== "build_outdated" ||
            !deferredRestart ||
            Boolean(status?.autoUpgrade?.failedRevision)))),
  );
  const canDismissDiagnostics = Boolean(diagnostics && !autoShowDiagnostics);
  const showDiagnosticsPanel = Boolean(diagnostics && (autoShowDiagnostics || diagPanelOpen));

  const isDismissibleOp = Boolean(operation?.settled && operation.outcome === "complete");
  const showOpStrip = Boolean(
    operation && operation.id !== activity.id && (!isDismissibleOp || operation.id !== dismissedId),
  );
  const opExpanded = Boolean(operation && opExpandedId === operation.id);
  const locale = useLocale();
  const opTime = operation ? formatClockTime(operation.updatedAt, locale) : null;

  const toggleOperationDetails = () => {
    if (operation) setOpExpandedId(opExpanded ? null : operation.id);
  };

  const runDiagnose = async () => {
    setActionError("");
    setDiagPanelOpen(true);
    await ctrl.diagnoseNow();
  };

  const onTroubleshootClick = () => {
    if (showDiagnosticsPanel && canDismissDiagnostics && !ctrl.diagnosing) {
      setDiagPanelOpen(false);
      return;
    }
    void runDiagnose();
  };

  const runRecoveryOption = async (opt: LocalHostRecoveryOption) => {
    setActionError("");
    const result = await ctrl.recoverNow({
      strategy: opt.strategy,
      ...(opt.port !== undefined ? { port: opt.port } : {}),
      ...(opt.targetPid !== undefined ? { expectedPid: opt.targetPid } : {}),
    });
    if (mountedRef.current && result?.operation) {
      setOperation(result.operation);
    }
  };

  const labelForRecovery = (opt: LocalHostRecoveryOption): string => {
    if (opt.strategy === "switch_port") {
      return opt.port ? t("host.diag.switchPort", { port: opt.port }) : t("host.diag.switchPortAuto");
    }
    if (opt.strategy === "takeover_port") {
      return t("host.diag.takeoverPort", { port: diagnostics?.port ?? 4317 });
    }
    return t("host.diag.resetAndStart");
  };

  const statusTone =
    status?.state === "running"
      ? "ok"
      : status?.state === "cleanup_failed"
        ? "err"
        : status?.state === "starting" || status?.state === "stopping"
          ? "run"
          : "";

  const blocked = status?.upgradeBlock ?? operation?.steps.find((step) => step.failure);
  const issue = blocked?.failure;
  const space = blocked?.space;
  const canRecheckStorage = issue === "storage_full" && (actions.includes("start") || actions.includes("restart"));
  const hasPrimaryActions = Boolean(
    !canRecheckStorage && (actions.length > 0 || (status && actions.length === 0 && operation?.settled !== false)),
  );
  const showImpactNote = Boolean(status?.state === "running" && operation?.settled !== false);
  const showHiddenReceiptLink = Boolean(operation?.settled && operation.id !== activity.id && !showOpStrip);
  const showStartupSuppressed = Boolean(
    status?.startup === "suppressed" && operation?.settled !== false && !ctrl.isRuntimeMissing,
  );
  const showErrorOrMessage = Boolean(error || (status?.message && !ctrl.isRuntimeMissing));
  const hasNotices = Boolean(
    issue ||
      ctrl.isRuntimeMissing ||
      ctrl.isUnmanagedRunning ||
      showStartupSuppressed ||
      deferredRestart ||
      (showDiagnosticsPanel && diagnostics) ||
      showErrorOrMessage,
  );

  const detailsTrailing =
    status && !issue && operation?.settled !== false && status.state !== "starting" && status.state !== "stopping" ? (
      status.connection === "unreachable" ? (
        <span className="local-host-details-trail is-err">{t("host.localConnection.unreachable")}</span>
      ) : (
        <span className="local-host-details-trail local-host-tabular">
          {[
            t(`host.localConnection.${status.connection}`),
            status.startup === "suppressed" ? t("host.startup.suppressed") : null,
          ]
            .filter(Boolean)
            .join(" · ")}
        </span>
      )
    ) : undefined;

  return (
    <div className="svc local-host" data-setting="set.host.service" tabIndex={-1}>
      <div className="svc-h local-host-head">
        <span className="local-host-mark" aria-hidden="true">
          <BrandMark size={36} />
        </span>
        <div className="grow2 local-host-identity">
          <div className="local-host-title-row">
            <b>{t("host.localService")}</b>
            {status && (
              <span className={`set-status local-host-status ${statusTone}`}>
                <i className="local-host-status-dot" aria-hidden="true" />
                {t(`host.state.${status.state}`)}
              </span>
            )}
          </div>
          {status?.state === "running" && (
            <div className="local-host-meta">
              <span>{t("host.serviceRuns")}</span>
            </div>
          )}
        </div>
        <div className="host-action-row local-host-actions">
          <div className="local-host-utils">
            <button
              type="button"
              className="ibtn sm"
              aria-label={t("right.refresh")}
              data-tip={t("right.refresh")}
              disabled={rechecking || busy}
              onClick={() => void refresh()}
            >
              {rechecking ? <span className="spin" /> : <Icon name="reload" cls="sm" />}
            </button>
            {ctrl.canDiagnose && (
              <button
                type="button"
                className="btn sm ghost local-host-diag-btn"
                aria-pressed={showDiagnosticsPanel && canDismissDiagnostics ? true : undefined}
                disabled={ctrl.diagnosing || busy}
                onClick={onTroubleshootClick}
              >
                {ctrl.diagnosing ? <span className="spin" /> : <Icon name="wrench" cls="xs" />}
                <span>{t(ctrl.diagnosing ? "host.diag.checking" : "host.diag.troubleshoot")}</span>
              </button>
            )}
          </div>
          {hasPrimaryActions && <span className="local-host-act-sep" aria-hidden="true" />}
          {hasPrimaryActions && (
            <div className="local-host-primary-acts">
              {actions
                .filter((action) => !(action === "restart" && deferredRestart))
                .map((action) => (
                  <button
                    type="button"
                    key={action}
                    className={`btn sm${action === "start" ? " primary" : action === "stop" ? " local-host-stop-btn" : ""}`}
                    disabled={busy}
                    aria-busy={(action === "start" && ctrl.starting) || undefined}
                    onClick={() => void act(action)}
                  >
                    {action === "start" && ctrl.starting ? (
                      <span className="spin" />
                    ) : action === "start" ? (
                      <Icon name="play" cls="xs" />
                    ) : null}
                    <span>
                      {action === "start" && ctrl.starting ? t("host.quickStarting") : t(`host.action.${action}`)}
                    </span>
                  </button>
                ))}
              {status && actions.length === 0 && operation?.settled !== false && (
                <button type="button" className="btn sm" disabled={rechecking || busy} onClick={() => void refresh()}>
                  <Icon name="reload" cls="xs" />
                  <span>{t("host.recheck")}</span>
                </button>
              )}
            </div>
          )}
        </div>
      </div>

      {hasNotices && (
        <div className="local-host-notices">
          {issue && (
            <div className="set-note err" role="status">
              <Icon name="info" cls="sm" />
              <span>
                {space
                  ? t("host.migrationSpace", {
                      required: space.requiredMiB.toLocaleString(locale),
                      available: space.availableMiB.toLocaleString(locale),
                      shortfall: (space.requiredMiB - space.availableMiB).toLocaleString(locale),
                    })
                  : t(issue === "storage_full" ? "host.freeSpace" : "host.checkData")}
              </span>
              {canRecheckStorage && (
                <button
                  type="button"
                  className="btn sm primary"
                  disabled={busy}
                  onClick={() => void act(actions.includes("start") ? "start" : "restart")}
                >
                  {t("host.recheckStorage")}
                </button>
              )}
            </div>
          )}
          {ctrl.isRuntimeMissing && (
            <div className="set-note err" role="status">
              <Icon name="info" cls="sm" />
              <span>{t("host.runtimeMissingHint")}</span>
            </div>
          )}

          {ctrl.isUnmanagedRunning && (
            <div className="svc-banner" role="status">
              <Icon name="info" cls="sm" />
              <span>{t("host.unmanagedHint")}</span>
            </div>
          )}

          {showStartupSuppressed && (
            <div className="svc-banner">
              <Icon name="info" cls="sm" />
              <span>{t("host.startupNote")}</span>
            </div>
          )}

          {deferredRestart && (
            <section
              className="local-host-deferred"
              role="status"
              aria-label={t(
                deferredRestart.reason === "build_outdated" && deferredRestart.trigger === "auto"
                  ? "host.deferredAutoTitle"
                  : "host.deferredTitle",
              )}
            >
              <div className="local-host-diag-head">
                <span className="local-host-diag-title">
                  <Icon name="clock" cls="sm" />
                  <b>
                    {t(
                      deferredRestart.reason === "build_outdated" && deferredRestart.trigger === "auto"
                        ? "host.deferredAutoTitle"
                        : "host.deferredTitle",
                    )}
                  </b>
                </span>
              </div>
              <Disclosure variant="pill" summary={t("host.viewProgress")}>
                <p className="local-host-diag-lead">
                  {(deferredRestart.busyJobs ?? 0) > 0
                    ? t("host.deferredBodyBusyJobs", {
                        active: deferredRestart.activeAgents,
                        pending: deferredRestart.pendingAgents,
                        jobs: deferredRestart.busyJobs ?? 0,
                      })
                    : t("host.deferredBody", {
                        active: deferredRestart.activeAgents,
                        pending: deferredRestart.pendingAgents,
                      })}
                </p>
                <ActiveAgentList agents={deferredRestart.activeAgentSummaries} />
              </Disclosure>
              <div className="local-host-diag-acts">
                {manager.cancelDeferredRestart && (
                  <button type="button" className="btn sm" disabled={busy} onClick={() => void cancelIdleRestart()}>
                    <Icon name="x" cls="xs" />
                    <span>{t("host.deferredCancel")}</span>
                  </button>
                )}
                {actions.includes("restart") && (
                  <button
                    type="button"
                    className="btn sm ghost"
                    disabled={busy}
                    onClick={() => void act("restart", { forceImmediate: true })}
                  >
                    <Icon name="reload" cls="xs" />
                    <span>{t("host.restartNow")}</span>
                  </button>
                )}
              </div>
            </section>
          )}

          {showDiagnosticsPanel && diagnostics && (
            <section
              className={`local-host-diag${diagnostics.issue === "none" ? " is-ok" : diagnostics.issue === "build_outdated" ? " is-info" : " is-warn"}`}
              aria-label={t("host.diag.title")}
            >
              <div className="local-host-diag-head">
                <span className="local-host-diag-title">
                  <Icon
                    name={
                      diagnostics.issue === "none"
                        ? "check"
                        : diagnostics.issue === "build_outdated"
                          ? "sparkles"
                          : "wrench"
                    }
                    cls="sm"
                  />
                  <b>{t("host.diag.title")}</b>
                </span>
                <div className="local-host-diag-utils">
                  <button
                    type="button"
                    className="btn xs ghost"
                    disabled={ctrl.diagnosing || busy}
                    onClick={() => void runDiagnose()}
                  >
                    {ctrl.diagnosing ? <span className="spin" /> : <Icon name="reload" cls="xs" />}
                    <span>{t(ctrl.diagnosing ? "host.diag.checking" : "host.diag.recheck")}</span>
                  </button>
                  <button type="button" className="btn xs ghost" onClick={() => void ctrl.copyDiagnosticSummary()}>
                    <Icon name="copy" cls="xs" />
                    <span>{t("host.diag.copyReport")}</span>
                  </button>
                  {ctrl.canRevealLog && (
                    <button type="button" className="btn xs ghost" onClick={() => void ctrl.revealLog()}>
                      <Icon name="folder" cls="xs" />
                      <span>{t("host.diag.openLogFolder")}</span>
                    </button>
                  )}
                  {canDismissDiagnostics && (
                    <button
                      type="button"
                      className="ibtn sm local-host-diag-close"
                      aria-label={t("host.diag.close")}
                      data-tip={t("host.diag.close")}
                      onClick={() => setDiagPanelOpen(false)}
                    >
                      <Icon name="x" cls="xs" />
                    </button>
                  )}
                </div>
              </div>

              <p className="local-host-diag-lead">
                {diagnostics.issue === "none"
                  ? hasAutoFallback && diagnostics.autoFallbackFromPort != null
                    ? t("host.diag.autoFallbackBanner", {
                        from: diagnostics.autoFallbackFromPort,
                        port: diagnostics.port,
                      })
                    : t("host.diag.healthy")
                  : ctrl.describeStatus(null)}
              </p>

              {occupantLine && <p className="local-host-diag-sub">{occupantLine}</p>}
              {diagnostics.portPinnedByEnv &&
                (diagnostics.issue === "port_conflict_ramulus" || diagnostics.issue === "port_conflict_foreign") && (
                  <p className="local-host-diag-sub">{t("host.diag.pinnedHint")}</p>
                )}
              {diagnostics.buildOutdated && status?.autoUpgrade?.failedRevision && (
                <div className="set-note err" role="status">
                  <Icon name="info" cls="sm" />
                  <span>
                    {t("host.autoUpgradeFailed", {
                      reason: (() => {
                        let msg = formatUserError(status.autoUpgrade.failedMessage || t("host.err.restartFailed"), t);
                        while (msg.endsWith(".") || msg.endsWith("。")) msg = msg.slice(0, -1);
                        return msg;
                      })(),
                    })}
                  </span>
                </div>
              )}
              {diagnostics.buildOutdated &&
                !deferredRestart &&
                status?.autoUpgrade?.dismissedRevision &&
                !status.autoUpgrade.failedRevision && (
                  <p className="local-host-diag-sub">{t("host.autoUpgradeDismissed")}</p>
                )}

              {(diagnostics.recoveryOptions.length > 0 ||
                (hasAutoFallback && !diagnostics.portPinnedByEnv && ctrl.canRecover) ||
                (diagnostics.buildOutdated && actions.includes("restart"))) && (
                <div className="local-host-diag-acts">
                  {ctrl.canRecover &&
                    diagnostics.recoveryOptions.map((opt) => (
                      <button
                        key={`${opt.strategy}:${opt.port ?? opt.targetPid ?? "default"}`}
                        type="button"
                        className={`btn sm${opt.recommended ? " primary" : ""}`}
                        disabled={busy || ctrl.diagnosing}
                        aria-busy={ctrl.recovering || undefined}
                        onClick={() => void runRecoveryOption(opt)}
                      >
                        {ctrl.recovering ? (
                          <span className="spin" />
                        ) : (
                          <Icon
                            name={
                              opt.strategy === "switch_port"
                                ? "play"
                                : opt.strategy === "takeover_port"
                                  ? "shield"
                                  : "reset"
                            }
                            cls="xs"
                          />
                        )}
                        <span>{ctrl.recovering ? t("host.diag.recovering") : labelForRecovery(opt)}</span>
                      </button>
                    ))}
                  {hasAutoFallback &&
                    !diagnostics.portPinnedByEnv &&
                    ctrl.canRecover &&
                    diagnostics.issue === "none" && (
                      <button
                        type="button"
                        className="btn sm"
                        disabled={busy || ctrl.diagnosing}
                        onClick={() => void ctrl.recoverNow({ strategy: "switch_port", port: diagnostics.defaultPort })}
                      >
                        <Icon name="reset" cls="xs" />
                        <span>{t("host.diag.returnDefaultPort", { port: diagnostics.defaultPort })}</span>
                      </button>
                    )}
                  {diagnostics.buildOutdated && actions.includes("restart") && !deferredRestart && (
                    <>
                      {manager.deferRestart ? (
                        <button
                          type="button"
                          className="btn sm primary"
                          disabled={busy}
                          onClick={() => void scheduleIdleRestart("build_outdated")}
                        >
                          <Icon name="clock" cls="xs" />
                          <span>{t("host.restartWhenIdle")}</span>
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className={`btn sm${manager.deferRestart ? "" : " primary"}`}
                        disabled={busy}
                        onClick={() => void act("restart")}
                      >
                        <Icon name="reload" cls="xs" />
                        <span>{t(manager.deferRestart ? "host.restartNow" : "host.action.restart")}</span>
                      </button>
                    </>
                  )}
                </div>
              )}

              {diagnostics.recentLogs.length > 0 && (
                <Disclosure
                  variant="pill"
                  className="local-host-diag-logs"
                  summary={`${t("host.diag.recentLogs")} (${diagnostics.recentLogs.length})`}
                >
                  <pre className="local-host-log-pre">{diagnostics.recentLogs.join("\n")}</pre>
                </Disclosure>
              )}
            </section>
          )}

          {showErrorOrMessage && (
            <div className={`set-note${error ? " err" : ""}`} role="status">
              <Icon name="info" cls="sm" />
              <span>{error ? formatUserError(error, t) : formatUserError(status?.message, t)}</span>
            </div>
          )}
        </div>
      )}

      {maintenance && (managed || restarting || activity.tracking || keepReceipt) && (
        <HostMaintenanceCard
          key={maintenance.scope}
          {...maintenance}
          local={{
            disabled: !managed || localBusy || !!deferredRestart,
            reconnecting: restarting || status?.connection === "connected",
            onActivity: setActivity,
          }}
        />
      )}

      {desktop && (
        <div
          className="local-host-prefs"
          data-setting="set.host.autoUpgrade"
          data-enabled={autoUpgradeEnabled ? "true" : "false"}
        >
          <WizardToggleList>
            <WizardToggleRow
              icon="sparkles"
              title={t("host.autoUpgrade")}
              description={t("host.autoUpgradeDesc")}
              checked={autoUpgradeEnabled}
              disabled={!autoUpgradeLoaded || savingAutoUpgrade}
              onChange={(checked) => void toggleAutoUpgrade(checked)}
            />
            {silentPatches !== undefined && (
              <WizardToggleRow
                icon="download"
                title={t("host.silentPatches")}
                description={t("host.silentPatchesDesc")}
                checked={silentPatches}
                disabled={!autoUpgradeEnabled || savingAutoUpgrade}
                onChange={(checked) => void toggleAutoUpgrade(checked, true)}
              />
            )}
          </WizardToggleList>
        </div>
      )}

      {status && (
        <Disclosure
          variant="section"
          className="set-disc-in-group local-host-details"
          summary={t("host.serviceDetails")}
          trailing={detailsTrailing}
        >
          <dl className="svc-grid local-host-grid">
            <div>
              <dt>{t("host.runStatus")}</dt>
              <dd>{t(`host.state.${status.state}`)}</dd>
            </div>
            <div>
              <dt>{t("host.clientConnection")}</dt>
              <dd className={status.connection === "unreachable" ? "local-host-unreachable" : undefined}>
                {t(`host.localConnection.${status.connection}`)}
              </dd>
            </div>
            <div>
              <dt>{t("host.startup")}</dt>
              <dd>{t(`host.startup.${status.startup}`)}</dd>
            </div>
            <div>
              <dt>{t("host.version")}</dt>
              <dd className="local-host-tabular">
                {status.instance?.version ? `v${status.instance.version}` : "—"}
                {status.instance?.pid ? (
                  <span className="local-host-pid-tag">{t("host.pidLabel", { pid: status.instance.pid })}</span>
                ) : null}
              </dd>
            </div>
            <div>
              <dt>{t("host.observedAt")}</dt>
              <dd className="local-host-tabular">{formatClockTime(status.observedAt, locale) ?? "—"}</dd>
            </div>
            <div className="local-host-grid-addr">
              <dt>{t("host.address")}</dt>
              <dd>
                <CopyChip
                  value={status.baseUrl}
                  display={status.baseUrl}
                  label={t("host.copyAddress")}
                  variant="value"
                />
              </dd>
            </div>
            <div className="local-host-grid-wide">
              <dt>{t("host.home")}</dt>
              <dd>
                <CopyChip value={status.home} display={status.home} label={t("host.copyPath")} variant="value" />
              </dd>
            </div>
            {status.instance?.id && (
              <div className="local-host-grid-wide">
                <dt>{t("host.instanceId")}</dt>
                <dd>
                  <CopyChip
                    value={status.instance.id}
                    display={status.instance.id}
                    label={t("host.copyId")}
                    variant="value"
                  />
                </dd>
              </div>
            )}
          </dl>
          {(showImpactNote || showHiddenReceiptLink) && (
            <div className="local-host-details-foot">
              {showImpactNote && (
                <p className="local-host-details-note">
                  <Icon name="info" cls="xs" />
                  <span>
                    <b>{t("host.impactCoverage")}:</b> {t("host.impactPartial")}
                  </span>
                </p>
              )}
              {showHiddenReceiptLink && operation && (
                <button
                  type="button"
                  className="btn xs local-host-details-receipt"
                  onClick={() => inspect(operation.id)}
                >
                  <Icon name="read" cls="xs" />
                  <span>{t("host.operationQuery")}</span>
                </button>
              )}
            </div>
          )}
        </Disclosure>
      )}

      {!status && !error && (
        <div className="svc-loading" role="status">
          <span className="spin" aria-hidden="true" />
          <span>{t("host.checking")}</span>
        </div>
      )}

      {showOpStrip && operation && (
        <div
          className="op local-host-op"
          data-outcome={operation.outcome}
          data-expanded={opExpanded ? "true" : "false"}
          aria-live="polite"
        >
          <div className="local-host-op-bar">
            <div className="local-host-op-summary">
              <span className={`local-host-op-ic ${outcomeTone[operation.outcome]}`} aria-hidden="true">
                {operation.outcome === "pending" ? (
                  <span className="spin" />
                ) : operation.outcome === "complete" ? (
                  <Icon name="check" cls="xs" />
                ) : (
                  <Icon name="info" cls="xs" />
                )}
              </span>
              <div className="local-host-op-copy">
                <b className="local-host-op-title">
                  {t(operation.settled ? "host.lastOperation" : "host.operation")} ·{" "}
                  {t(`host.action.${operation.action}`)}
                </b>
                <span className={`set-status ${outcomeTone[operation.outcome]}`}>
                  {t(`host.operation.${operation.outcome}`)}
                </span>
                {opTime && <span className="local-host-op-time local-host-tabular">{opTime}</span>}
              </div>
            </div>
            <div className="local-host-op-acts">
              {!operation.settled && (
                <button type="button" className="btn xs" onClick={() => inspect(operation.id)}>
                  <Icon name="read" cls="xs" />
                  <span>{t("host.operationQuery")}</span>
                </button>
              )}
              {
                <button
                  type="button"
                  className="btn xs ghost local-host-op-toggle"
                  aria-expanded={opExpanded}
                  onClick={toggleOperationDetails}
                >
                  <span>
                    {t(
                      opExpanded
                        ? "host.operationDismiss"
                        : operation.settled
                          ? "host.operationDetails"
                          : "host.viewProgress",
                    )}
                  </span>
                  <Icon name="chev" cls="xs local-host-op-chev" />
                </button>
              }
              {isDismissibleOp && (
                <button
                  type="button"
                  className="ibtn sm local-host-op-close"
                  aria-label={t("host.operationClose")}
                  data-tip={t("host.operationClose")}
                  onClick={() => setDismissedId(operation.id)}
                >
                  <Icon name="x" cls="xs" />
                </button>
              )}
            </div>
          </div>

          {opExpanded && (
            <div className="local-host-op-body">
              <OperationTimeline operation={operation} />
              {operation.settled && (
                <div className="local-host-op-foot">
                  <span className="local-host-op-id-row">
                    <span className="local-host-op-id-label">{t("host.operationId")}</span>
                    <CopyChip value={operation.id} display={shortId(operation.id)} label={t("host.copyId")} />
                  </span>
                  <button type="button" className="btn xs" onClick={() => inspect(operation.id)}>
                    <Icon name="read" cls="xs" />
                    <span>{t("host.operationQuery")}</span>
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
