// Guided Setup & Permission Wizard (.dlg.wiz) for opening a Ramulus Computer V2 session.
import "./computer.css";
import type { ComputerStatus } from "@ramulus/client";
import type { ComputerSession, ComputerTarget } from "@ramulus/core";
import type { MessageKey } from "@ramulus/i18n";
import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useComputerDestStore } from "../destinations/computer/store.ts";
import { formatUserError } from "../errors.ts";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import type { SystemPermissionDragTarget, SystemPrivacyPane } from "../platform.ts";
import { PermissionGuideLiveStrip, useNativePermissionGuide } from "../settings/PermissionGuideBanner.tsx";
import { resolveCreationTargetPaneId, type ShellApi } from "../shell/api.ts";
import { useShell } from "../shell/context.ts";
import { detectClientOS } from "../shell/environment.ts";
import { findPane } from "../state/layout.ts";
import {
  WizardFooter,
  WizardHead,
  WizardOptionCard,
  WizardOptionGroup,
  WizardRail,
  WizardStep,
} from "../ui/Wizard.tsx";
import { computerKey } from "../workbench/keys.ts";
import { getComputerClientForHost } from "./host-helpers.ts";

export interface ComputerWizardProps {
  close(): void;
  onOpened?(session: ComputerSession): void;
  initialStep?: "perms" | "target";
  workspaceId?: string | null;
  hostKey?: string | null;
  paneId?: string | undefined;
}

export function openComputerWizard(
  api: ShellApi,
  opts?: {
    initialStep?: "perms" | "target";
    workspaceId?: string | null;
    hostKey?: string | null;
    paneId?: string;
    onOpened?: (s: ComputerSession) => void;
  },
) {
  const targetPaneId = resolveCreationTargetPaneId(api, opts?.paneId);
  return api.overlays.dialog(
    (close) => (
      <ComputerWizard
        close={close}
        {...(opts?.initialStep ? { initialStep: opts.initialStep } : {})}
        {...(opts?.workspaceId !== undefined ? { workspaceId: opts.workspaceId } : {})}
        {...(opts?.hostKey !== undefined ? { hostKey: opts.hostKey } : {})}
        {...(targetPaneId ? { paneId: targetPaneId } : {})}
        {...(opts?.onOpened ? { onOpened: opts.onOpened } : {})}
      />
    ),
    { title: api.t("computer.wizard.title"), cls: "wiz" },
  );
}

type ComputerHostOs = "darwin" | "win32" | "linux";

interface ComputerOsCopyKeys {
  permsHead: MessageKey;
  permsSub: MessageKey;
  permAccessibility: MessageKey;
  permAccessibilityDesc: MessageKey;
  permScreenRecording: MessageKey;
  permScreenRecordingDesc: MessageKey;
  openSettings: MessageKey;
  openSettingsManual: MessageKey;
  accessibilityHint: MessageKey;
  screenRecordingHint: MessageKey;
  restartNeededHint: MessageKey;
}

const COMPUTER_OS_COPY: Record<ComputerHostOs, ComputerOsCopyKeys> = {
  darwin: {
    permsHead: "computer.wizard.permsHead",
    permsSub: "computer.wizard.permsSub",
    permAccessibility: "computer.wizard.permAccessibility",
    permAccessibilityDesc: "computer.wizard.permAccessibilityDesc",
    permScreenRecording: "computer.wizard.permScreenRecording",
    permScreenRecordingDesc: "computer.wizard.permScreenRecordingDesc",
    openSettings: "computer.wizard.openSettings",
    openSettingsManual: "computer.wizard.openSettingsManual",
    accessibilityHint: "computer.wizard.accessibilityStaleHint",
    screenRecordingHint: "computer.wizard.screenRecordingRestartHint",
    restartNeededHint: "computer.wizard.restartNeededHint",
  },
  win32: {
    permsHead: "computer.wizard.win.permsHead",
    permsSub: "computer.wizard.win.permsSub",
    permAccessibility: "computer.wizard.win.permAccessibility",
    permAccessibilityDesc: "computer.wizard.win.permAccessibilityDesc",
    permScreenRecording: "computer.wizard.win.permScreenRecording",
    permScreenRecordingDesc: "computer.wizard.win.permScreenRecordingDesc",
    openSettings: "computer.wizard.win.openSettings",
    openSettingsManual: "computer.wizard.win.openSettingsManual",
    accessibilityHint: "computer.wizard.win.accessibilityHint",
    screenRecordingHint: "computer.wizard.win.screenRecordingHint",
    restartNeededHint: "computer.wizard.win.restartNeededHint",
  },
  linux: {
    permsHead: "computer.wizard.linux.permsHead",
    permsSub: "computer.wizard.linux.permsSub",
    permAccessibility: "computer.wizard.linux.permAccessibility",
    permAccessibilityDesc: "computer.wizard.linux.permAccessibilityDesc",
    permScreenRecording: "computer.wizard.linux.permScreenRecording",
    permScreenRecordingDesc: "computer.wizard.linux.permScreenRecordingDesc",
    openSettings: "computer.wizard.linux.openSettings",
    openSettingsManual: "computer.wizard.linux.openSettingsManual",
    accessibilityHint: "computer.wizard.linux.accessibilityHint",
    screenRecordingHint: "computer.wizard.linux.screenRecordingHint",
    restartNeededHint: "computer.wizard.linux.restartNeededHint",
  },
};

function resolveComputerHostOs(statusPlatform: string | undefined, isRemoteHost: boolean): ComputerHostOs {
  const raw = (statusPlatform ?? "").toLowerCase();
  if (raw === "win32" || raw.startsWith("win")) return "win32";
  if (raw === "linux") return "linux";
  if (raw === "darwin" || raw.startsWith("mac")) return "darwin";
  if (!isRemoteHost) {
    const clientOs = detectClientOS();
    if (clientOs === "windows") return "win32";
    if (clientOs === "linux") return "linux";
  }
  return "darwin";
}

function waitMs(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function ComputerWizard({ close, onOpened, initialStep, workspaceId, hostKey, paneId }: ComputerWizardProps) {
  const api = useShell();
  const t = useT();
  const computer = useMemo(() => getComputerClientForHost(api.host, hostKey), [api.host, hostKey]);
  const effectiveHostKey = useMemo(() => {
    if (hostKey) return hostKey;
    const sources = api.host.getState().hostSources ?? [];
    return sources.find((s) => s.local)?.key ?? sources[0]?.key ?? "local";
  }, [api.host, hostKey]);
  const isRemoteHost = useMemo(() => {
    if (!hostKey) return false;
    const src = api.host.getState().hostSources?.find((s) => s.key === hostKey);
    return Boolean(src && !src.local);
  }, [api.host, hostKey]);

  const [status, setStatus] = useState<ComputerStatus | null>(null);
  const [targets, setTargets] = useState<ComputerTarget[]>([]);
  const [selectedId, setSelectedId] = useState<string>("__virtual_display__");
  const [step, setStep] = useState<number>(initialStep === "target" ? 1 : 0);
  const [highest, setHighest] = useState<number>(initialStep === "target" ? 1 : 0);
  const [loading, setLoading] = useState(true);
  const [rechecking, setRechecking] = useState(false);
  const [refreshingRuntime, setRefreshingRuntime] = useState(false);
  const [openingPane, setOpeningPane] = useState<SystemPrivacyPane | null>(null);
  const [dragTarget, setDragTarget] = useState<SystemPermissionDragTarget | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const refreshAbortRef = useRef<AbortController | null>(null);
  const runtimeAbortRef = useRef<AbortController | null>(null);
  const autoRefreshedRef = useRef(false);
  const stepRef = useRef(step);
  stepRef.current = step;
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      refreshAbortRef.current?.abort();
      refreshAbortRef.current = null;
      runtimeAbortRef.current?.abort();
      runtimeAbortRef.current = null;
    };
  }, []);

  const syncHostSnapshot = useCallback(
    (st: ComputerStatus, list?: ComputerTarget[]) => {
      useComputerDestStore.getState().setHostSnapshot(effectiveHostKey, {
        status: st,
        ...(list ? { targets: list } : {}),
        loading: false,
        error: null,
        updatedAt: Date.now(),
      });
    },
    [effectiveHostKey],
  );

  const applyStatusAndTargets = useCallback(
    (st: ComputerStatus, list: ComputerTarget[] | null, opts?: { autoAdvance?: boolean }) => {
      setStatus(st);
      if (list) setTargets(list);
      syncHostSnapshot(st, list ?? undefined);
      if (st.ready && opts?.autoAdvance) {
        setStep(1);
        setHighest(1);
      }
      const firstTarget = list?.[0];
      if (firstTarget && !st.capabilities.virtualDisplay) {
        setSelectedId((prev) => (prev === "__virtual_display__" ? firstTarget.id : prev));
      }
    },
    [syncHostSnapshot],
  );

  const refreshAll = useCallback(
    async (opts?: { fresh?: boolean }): Promise<ComputerStatus | null> => {
      refreshAbortRef.current?.abort();
      const controller = new AbortController();
      refreshAbortRef.current = controller;
      setLoading(true);
      setError("");
      try {
        const st = await computer.status(controller.signal, opts?.fresh ? { fresh: true } : undefined);
        if (!mountedRef.current || controller.signal.aborted) return null;
        const shouldListTargets = st.ready || stepRef.current === 1;
        const list = shouldListTargets
          ? await computer.listTargets({ signal: controller.signal }).catch(() => [])
          : null;
        if (!mountedRef.current || controller.signal.aborted) return null;
        applyStatusAndTargets(st, list, { autoAdvance: initialStep !== "perms" });
        return st;
      } catch (err) {
        if (!mountedRef.current || controller.signal.aborted) return null;
        setError(formatUserError(err, t));
        return null;
      } finally {
        if (mountedRef.current && !controller.signal.aborted) {
          setLoading(false);
        }
      }
    },
    [applyStatusAndTargets, computer, initialStep, t],
  );

  useEffect(() => {
    void refreshAll();
    return () => {
      refreshAbortRef.current?.abort();
    };
  }, [refreshAll]);

  const canOpenSystemSettings = !isRemoteHost && typeof api.platform.openSystemPrivacySettings === "function";
  const sysPermAdapter = !isRemoteHost ? api.platform.systemPermissions : undefined;
  const nativeGuide = useNativePermissionGuide(sysPermAdapter);
  const canRefreshRuntime = !isRemoteHost && typeof api.platform.refreshComputerRuntime === "function";

  useEffect(() => {
    if (!sysPermAdapter) {
      setDragTarget(null);
      return;
    }
    let alive = true;
    void sysPermAdapter
      .inspect()
      .then((snap) => {
        if (alive && snap.platform === "darwin") {
          setDragTarget(snap.dragTarget ?? null);
        }
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [sysPermAdapter]);

  const refreshRuntimeAndRecheck = useCallback(async (): Promise<ComputerStatus | null> => {
    const refreshRuntime = api.platform.refreshComputerRuntime;
    if (isRemoteHost || !refreshRuntime) {
      return refreshAll({ fresh: true });
    }
    runtimeAbortRef.current?.abort();
    const ctrl = new AbortController();
    runtimeAbortRef.current = ctrl;
    setRefreshingRuntime(true);
    setError("");
    try {
      const restarted = await refreshRuntime().catch(() => false);
      if (!mountedRef.current || ctrl.signal.aborted) return null;
      if (!restarted) {
        return refreshAll({ fresh: true });
      }
      // Give the newly spawned embedded daemon a brief window to bind and let Host IPC reconnect.
      let latest: ComputerStatus | null = null;
      for (let attempt = 0; attempt < 4; attempt++) {
        await waitMs(attempt === 0 ? 220 : 250, ctrl.signal);
        if (!mountedRef.current || ctrl.signal.aborted) return null;
        try {
          latest =
            attempt === 0 && typeof computer.reconnect === "function"
              ? await computer.reconnect(ctrl.signal)
              : await computer.status(ctrl.signal, { fresh: true });
          if (latest.ready || (latest.connected && !latest.permissions?.restartRequired)) {
            break;
          }
        } catch {
          // Retry briefly while embedded daemon restarts.
        }
      }
      if (!mountedRef.current || ctrl.signal.aborted) return null;
      if (latest) {
        const list = latest.ready ? await computer.listTargets({ signal: ctrl.signal }).catch(() => []) : null;
        if (!mountedRef.current || ctrl.signal.aborted) return null;
        applyStatusAndTargets(latest, list, { autoAdvance: latest.ready });
        return latest;
      }
      return refreshAll({ fresh: true });
    } finally {
      if (mountedRef.current && runtimeAbortRef.current === ctrl) {
        setRefreshingRuntime(false);
      }
    }
  }, [api.platform.refreshComputerRuntime, applyStatusAndTargets, computer, isRemoteHost, refreshAll]);

  // If the daemon reports fresh macOS grants are active but its own long-lived process cached a
  // negative TCC preflight earlier, transparently restart Desktop's embedded daemon once.
  useEffect(() => {
    const restartRequired = Boolean(status?.permissions?.restartRequired);
    if (!restartRequired) {
      autoRefreshedRef.current = false;
      return;
    }
    if (step !== 0 || !canRefreshRuntime || autoRefreshedRef.current || refreshingRuntime) return;
    autoRefreshedRef.current = true;
    void refreshRuntimeAndRecheck();
  }, [canRefreshRuntime, refreshRuntimeAndRecheck, refreshingRuntime, status?.permissions?.restartRequired, step]);

  // Poll permission readiness (and recheck immediately on window focus) while waiting on Step 1
  useEffect(() => {
    if (step !== 0 || status?.ready || refreshingRuntime) return;
    let alive = true;
    let inflight: AbortController | null = null;
    const pollOnce = () => {
      inflight?.abort();
      const ctrl = new AbortController();
      inflight = ctrl;
      void computer
        .status(ctrl.signal, { fresh: true })
        .then((st) => {
          if (!alive || ctrl.signal.aborted) return;
          if (st.ready) {
            void computer
              .listTargets({ signal: ctrl.signal })
              .catch(() => [])
              .then((list) => {
                if (alive && !ctrl.signal.aborted) {
                  applyStatusAndTargets(st, list, { autoAdvance: true });
                }
              });
          } else {
            applyStatusAndTargets(st, null, { autoAdvance: false });
          }
        })
        .catch(() => {});
    };
    const id = setInterval(pollOnce, 1500);
    window.addEventListener("focus", pollOnce);
    return () => {
      alive = false;
      clearInterval(id);
      window.removeEventListener("focus", pollOnce);
      inflight?.abort();
    };
  }, [applyStatusAndTargets, computer, refreshingRuntime, status?.ready, step]);

  const steps = useMemo(
    () => [
      { id: "perms", label: t("computer.wizard.stepPerms") },
      { id: "target", label: t("computer.wizard.stepTarget") },
    ],
    [t],
  );

  const hostOs = resolveComputerHostOs(status?.platform, isRemoteHost);
  const osCopy = COMPUTER_OS_COPY[hostOs];

  const openSystemPrivacy = async (pane: SystemPrivacyPane) => {
    if (openingPane) return;
    setError("");
    setOpeningPane(pane);
    try {
      if (
        hostOs === "darwin" &&
        sysPermAdapter &&
        typeof sysPermAdapter.openDragGuide === "function" &&
        (pane === "accessibility" || pane === "screen_recording")
      ) {
        const opened = await nativeGuide.launchGuide(pane, ["accessibility", "screen_recording"]);
        if (!mountedRef.current) return;
        if (!opened) setError(t("computer.wizard.openSettingsFailed"));
        return;
      }
      const opener = api.platform.openSystemPrivacySettings;
      if (!opener) {
        setError(t(osCopy.openSettingsManual));
        return;
      }
      const opened = await opener(pane);
      if (!mountedRef.current) return;
      if (!opened) {
        setError(t("computer.wizard.openSettingsFailed"));
      }
    } catch (err) {
      if (!mountedRef.current) return;
      setError(formatUserError(err, t));
    } finally {
      if (mountedRef.current) setOpeningPane(null);
    }
  };

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy || rechecking || refreshingRuntime) return;
    if (step === 0) {
      if (status?.ready) {
        setStep(1);
        setHighest(1);
        return;
      }
      setRechecking(true);
      try {
        const shouldRefreshRuntime =
          canRefreshRuntime && (Boolean(status?.permissions?.restartRequired) || status?.status === "unavailable");
        let nextStatus: ComputerStatus | null;
        if (shouldRefreshRuntime) {
          nextStatus = await refreshRuntimeAndRecheck();
        } else if (status?.status === "unavailable" && typeof computer.reconnect === "function") {
          try {
            const st = await computer.reconnect();
            if (!mountedRef.current) return;
            const list = st.ready ? await computer.listTargets().catch(() => []) : null;
            if (!mountedRef.current) return;
            applyStatusAndTargets(st, list, { autoAdvance: st.ready });
            nextStatus = st;
          } catch (err) {
            if (!mountedRef.current) return;
            setError(formatUserError(err, t));
            nextStatus = null;
          }
        } else {
          nextStatus = await refreshAll({ fresh: true });
        }
        if (!mountedRef.current) return;
        if (nextStatus?.permissions?.restartRequired && canRefreshRuntime && !shouldRefreshRuntime) {
          nextStatus = await refreshRuntimeAndRecheck();
          if (!mountedRef.current) return;
        }
        if (nextStatus?.ready) {
          setStep(1);
          setHighest(1);
        }
      } finally {
        if (mountedRef.current) setRechecking(false);
      }
      return;
    }

    setBusy(true);
    setError("");
    try {
      const isVirtual = selectedId === "__virtual_display__";
      const resolvedWorkspaceId = (() => {
        if (workspaceId !== undefined) return workspaceId;
        if (hostKey) return null;
        const uiState = api.ui.getState();
        const hostState = api.host.getState();
        const tabKey =
          uiState.dest === "workbench"
            ? paneId
              ? (() => {
                  const p = findPane(api.group(uiState, "workbench"), paneId);
                  return p ? (p.tabs[p.act] ?? null) : api.activeKey();
                })()
              : api.activeKey()
            : null;
        const paneWs = tabKey ? api.dests.workbench.tabs?.wsOf?.(tabKey, hostState, uiState) : null;
        return paneWs ?? uiState.ws ?? null;
      })();
      const session = await computer.openSession(isVirtual ? "virtual:new" : selectedId, {
        ...(hostKey ? { hostKey } : {}),
        workspaceId: resolvedWorkspaceId,
        ...(isVirtual ? { createVirtualDisplay: { width: 1440, height: 900, name: "Ramulus Agent Display" } } : {}),
      });
      close();
      if (onOpened) onOpened(session);
      else api.openTab(computerKey(session.id), { dest: "workbench", ...(paneId ? { paneId } : { beside: true }) });
    } catch (err) {
      setError(formatUserError(err, t));
    } finally {
      setBusy(false);
    }
  }

  const isCheckingInitial = loading && !status;
  const permsMissing = status?.status === "permissions-required";
  const daemonOffline = Boolean(status && !status.ready && !permsMissing);
  const axGranted = status ? (status.permissions?.accessibility ?? status.ready) : false;
  const srGranted = status ? (status.permissions?.screenRecording ?? status.ready) : false;
  const restartRequired = Boolean(status?.permissions?.restartRequired);
  const showVirtualDisplay = status?.capabilities.virtualDisplay !== false;

  const axState = isCheckingInitial ? "checking" : daemonOffline ? "unknown" : axGranted ? "ok" : "missing";
  const srState = isCheckingInitial ? "checking" : daemonOffline ? "unknown" : srGranted ? "ok" : "missing";

  const step0Notice = refreshingRuntime
    ? t("computer.wizard.applyingPermissions")
    : permsMissing && restartRequired && axGranted && srGranted
      ? t(osCopy.restartNeededHint)
      : permsMissing && !canOpenSystemSettings
        ? t(osCopy.openSettingsManual)
        : permsMissing && !axGranted
          ? t(osCopy.accessibilityHint)
          : permsMissing && !srGranted
            ? t(osCopy.screenRecordingHint)
            : daemonOffline
              ? status?.message || t("computer.wizard.daemonUnavailable")
              : null;

  return (
    <form className="wiz-form" onSubmit={(e) => void submit(e)}>
      <WizardRail
        steps={steps}
        current={step}
        highest={Math.max(highest, status?.ready ? 1 : 0)}
        disabled={busy}
        onSelect={(idx) => {
          setError("");
          setStep(idx);
        }}
      />

      {step === 0 ? (
        <WizardStep stepKey="perms">
          <WizardHead
            title={t(osCopy.permsHead)}
            sub={t(osCopy.permsSub)}
            badge={
              !isRemoteHost && api.platform.systemPermissions ? (
                <button
                  type="button"
                  className="btn xs ghost"
                  onClick={() => {
                    close();
                    api.openSettings("systemPermissions");
                  }}
                >
                  <Icon name="lock" cls="xs" />
                  <span>{t("computer.wizard.allSystemPerms")}</span>
                </button>
              ) : undefined
            }
          />
          <div className="comp-perm-list">
            <div className="comp-perm-card" data-ok={axState === "ok" ? "true" : "false"} data-state={axState}>
              <span className="comp-perm-light" aria-hidden="true" />
              <div className="comp-perm-copy">
                <b>{t(osCopy.permAccessibility)}</b>
                <span>{t(osCopy.permAccessibilityDesc)}</span>
              </div>
              <span className={`tag${axState === "ok" ? " ok" : axState === "missing" ? " att" : ""}`}>
                {axState === "checking"
                  ? t("computer.wizard.permChecking")
                  : axState === "unknown"
                    ? "—"
                    : t(axGranted ? "computer.wizard.permGranted" : "computer.wizard.permMissing")}
              </span>
              {permsMissing && !axGranted && canOpenSystemSettings ? (
                <button
                  type="button"
                  className="btn sm"
                  disabled={openingPane !== null || refreshingRuntime}
                  aria-busy={openingPane === "accessibility" || undefined}
                  onClick={() => void openSystemPrivacy("accessibility")}
                >
                  {t(osCopy.openSettings)}
                </button>
              ) : null}
            </div>

            <div className="comp-perm-card" data-ok={srState === "ok" ? "true" : "false"} data-state={srState}>
              <span className="comp-perm-light" aria-hidden="true" />
              <div className="comp-perm-copy">
                <b>{t(osCopy.permScreenRecording)}</b>
                <span>{t(osCopy.permScreenRecordingDesc)}</span>
              </div>
              <span className={`tag${srState === "ok" ? " ok" : srState === "missing" ? " att" : ""}`}>
                {srState === "checking"
                  ? t("computer.wizard.permChecking")
                  : srState === "unknown"
                    ? "—"
                    : t(srGranted ? "computer.wizard.permGranted" : "computer.wizard.permMissing")}
              </span>
              {permsMissing && !srGranted && canOpenSystemSettings ? (
                <button
                  type="button"
                  className="btn sm"
                  disabled={openingPane !== null || refreshingRuntime}
                  aria-busy={openingPane === "screen_recording" || undefined}
                  onClick={() => void openSystemPrivacy("screen_recording")}
                >
                  {t(osCopy.openSettings)}
                </button>
              ) : null}
            </div>
          </div>
          {hostOs === "darwin" && sysPermAdapter && dragTarget && nativeGuide.guideState.active ? (
            <PermissionGuideLiveStrip
              adapter={sysPermAdapter}
              dragTarget={dragTarget}
              paneIds={["accessibility", "screen_recording"]}
              guide={nativeGuide}
            />
          ) : null}
          {step0Notice ? (
            <div className="notice">
              <Icon name="info" cls="sm" />
              <span>{step0Notice}</span>
            </div>
          ) : null}
        </WizardStep>
      ) : (
        <WizardStep stepKey="target">
          <WizardHead
            title={t("computer.wizard.targetHead")}
            sub={t("computer.wizard.targetSub")}
            badge={
              <button
                type="button"
                className="btn xs ghost"
                disabled={loading}
                onClick={() => void refreshAll({ fresh: true })}
              >
                <Icon name="reload" cls="xs" />
                <span>{t("computer.wizard.refreshTargets")}</span>
              </button>
            }
          />
          <div className="wiz-scroll">
            <div className="comp-wiz-targets" data-has-vdisplay={showVirtualDisplay ? "true" : undefined}>
              <WizardOptionGroup mode="radio" layout="grid" label={t("computer.wizard.stepTarget")}>
                {showVirtualDisplay ? (
                  <WizardOptionCard
                    mode="radio"
                    icon="deck"
                    title={t("computer.wizard.virtualDisplay")}
                    description={t("computer.wizard.virtualDisplayDesc")}
                    badge="1440×900"
                    selected={selectedId === "__virtual_display__"}
                    onSelect={() => setSelectedId("__virtual_display__")}
                  />
                ) : null}

                {targets.map((target) => (
                  <WizardOptionCard
                    key={target.id}
                    mode="radio"
                    icon={target.kind === "window" ? "panels" : "monitor"}
                    title={target.label}
                    description={[
                      target.appName,
                      `${Math.round(target.bounds.width)}×${Math.round(target.bounds.height)}`,
                      target.onCurrentSpace ? t("computer.wizard.currentSpace") : null,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                    badge={t(target.backgroundCapable ? "computer.wizard.bgCapable" : "computer.wizard.fgOnly")}
                    selected={selectedId === target.id}
                    onSelect={() => setSelectedId(target.id)}
                  />
                ))}
              </WizardOptionGroup>
            </div>
            {!loading && !showVirtualDisplay && targets.length === 0 ? (
              <div className="notice">
                <Icon name="info" cls="sm" />
                <span>{t("computer.wizard.noTargets")}</span>
              </div>
            ) : null}
          </div>
        </WizardStep>
      )}

      {error ? (
        <div className="notice err" role="alert">
          <Icon name="info" cls="sm" />
          <span>{error}</span>
        </div>
      ) : null}

      <WizardFooter
        onBack={step > 0 ? () => setStep(0) : undefined}
        backDisabled={busy}
        stepLabel={t("wizard.stepOf", { current: step + 1, total: steps.length })}
        onCancel={close}
        cancelDisabled={busy}
        primaryLabel={
          step === 0
            ? rechecking || refreshingRuntime
              ? t("computer.wizard.rechecking")
              : status?.ready
                ? t("wizard.next")
                : t("computer.wizard.recheck")
            : t("computer.wizard.startSession")
        }
        primaryArrow={step === 0 && !rechecking && !refreshingRuntime}
        primaryDisabled={busy || rechecking || refreshingRuntime || (step === 1 && !selectedId)}
      />
    </form>
  );
}
