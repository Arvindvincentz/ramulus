// Guided Setup & Permission Wizard (.dlg.wiz) for opening a Ramulus Computer V2 session.
import { readComposerMemory } from "../model/host-composer-memory.ts";
import "./computer.css";
import type { ComputerStatus } from "@ramulus/client";
import type {
  CommandInput,
  ComputerLiveSettings,
  ComputerLiveSubMode,
  ComputerSession,
  ComputerTarget,
} from "@ramulus/core";
import { supportsLiveObservations } from "@ramulus/core";
import type { MessageKey } from "@ramulus/i18n";
import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { computerSnapshotScope, useComputerDestStore } from "../destinations/computer/store.ts";
import { formatUserError } from "../errors.ts";
import { useHostTree } from "../host.tsx";
import { type T, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useHostPermissionPrefs } from "../model/host-permission-settings.ts";
import type { SystemPermissionDragTarget, SystemPrivacyPane } from "../platform.ts";
import { Seg } from "../settings/controls.tsx";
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
import { computerReadError, getComputerClientForHost } from "./host-helpers.ts";
import { useLivePickerFocus } from "./live-entry.ts";
import { liveStartOptions } from "./live-notes.ts";
import { defaultLiveDraft, hasLiveProvider, liveModelSelected, warmLiveAgent } from "./live-warm.ts";

export interface ComputerWizardProps {
  close(): void;
  onOpened?(session: ComputerSession): void;
  onSelectLiveTarget?(target: ComputerTarget): Promise<void>;
  isLiveEntryCurrent?(): boolean;
  initialStep?: "perms" | "target";
  liveSubMode?: ComputerLiveSubMode;
  agentId?: string;
  liveDraft?: CommandInput<"agent.create">;
  workspaceId?: string | null;
  hostKey?: string | null;
  paneId?: string | undefined;
}

export function openComputerWizard(api: ShellApi, opts?: Omit<ComputerWizardProps, "close">) {
  const targetPaneId = resolveCreationTargetPaneId(api, opts?.paneId);
  return api.overlays.dialog(
    (close) => (
      <ComputerWizard
        close={close}
        {...(opts?.initialStep ? { initialStep: opts.initialStep } : {})}
        {...(opts?.isLiveEntryCurrent ? { isLiveEntryCurrent: opts.isLiveEntryCurrent } : {})}
        {...(opts?.liveSubMode ? { liveSubMode: opts.liveSubMode } : {})}
        {...(opts?.agentId ? { agentId: opts.agentId } : {})}
        {...(opts?.liveDraft ? { liveDraft: opts.liveDraft } : {})}
        {...(opts?.workspaceId !== undefined ? { workspaceId: opts.workspaceId } : {})}
        {...(opts?.hostKey !== undefined ? { hostKey: opts.hostKey } : {})}
        {...(targetPaneId ? { paneId: targetPaneId } : {})}
        {...(opts?.onOpened ? { onOpened: opts.onOpened } : {})}
        {...(opts?.onSelectLiveTarget ? { onSelectLiveTarget: opts.onSelectLiveTarget } : {})}
      />
    ),
    { title: api.t(opts?.liveSubMode ? "computer.settings.mode.live.title" : "computer.wizard.title"), cls: "wiz" },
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

export function sameComputerTarget(a: ComputerTarget, b: ComputerTarget) {
  if (a.kind !== b.kind || a.id !== b.id) return false;
  return a.kind === "window" ? a.pid === b.pid && a.windowId === b.windowId : a.displayId === b.displayId;
}

function targetTitle(target: ComputerTarget, t: T): string {
  if (target.kind !== "display") return target.label;
  // Only localize generated driver labels. Keep hardware and custom names.
  const name = target.label.replace(/\s*\(\d+x\d+\)$/u, "");
  if (target.id === "primary" && name === "Primary Display") return t("computer.wizard.mainDisplay");
  if (target.displayId != null && name === `Display ${target.displayId}`) {
    return t("computer.wizard.displayNumber", { id: target.displayId });
  }
  return target.label;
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

export function ComputerWizard({
  close,
  onOpened,
  onSelectLiveTarget,
  isLiveEntryCurrent,
  initialStep,
  workspaceId,
  hostKey: requestedHostKey,
  paneId,
  liveSubMode: initialLiveMode,
  agentId,
  liveDraft,
}: ComputerWizardProps) {
  const api = useShell();
  const t = useT();
  const liveSubMode = initialLiveMode;
  const hostKey = useMemo(
    () => requestedHostKey ?? (workspaceId ? api.host.directory?.sourceForWorkspace(workspaceId)?.key : undefined),
    [api.host, requestedHostKey, workspaceId],
  );
  const computer = useMemo(() => getComputerClientForHost(api.host, hostKey), [api.host, hostKey]);
  const permissionPrefs = useHostPermissionPrefs(workspaceId);
  const effectiveHostKey = useMemo(() => {
    if (hostKey) return hostKey;
    const sources = api.host.getState().hostSources ?? [];
    return sources.find((s) => s.local)?.key ?? sources[0]?.key ?? "local";
  }, [api.host, hostKey]);
  const source = useHostTree((s) => s.hostSources?.find((entry) => entry.key === effectiveHostKey));
  // An unresolved or removed paired Host must not fall back to this Mac's privacy settings.
  const isRemoteHost = source ? !source.local : Boolean(api.host.directory || effectiveHostKey !== "local");
  const canManageLocalPermissions =
    !isRemoteHost &&
    (!source ||
      (source.enabled &&
        source.connection === "live" &&
        (!source.capabilities || source.capabilities.includes("computer"))));

  const [status, setStatus] = useState<ComputerStatus | null>(null);
  const [targets, setTargets] = useState<ComputerTarget[]>([]);
  const [selection, setSelection] = useState<ComputerTarget | null>(null);
  const [targetKind, setTargetKind] = useState<ComputerTarget["kind"]>("window");
  const firstStep = initialStep === "target" || (liveSubMode && initialStep !== "perms") ? 1 : 0;
  const [step, setStep] = useState<number>(firstStep);
  const [highest, setHighest] = useState<number>(firstStep);
  const [loading, setLoading] = useState(true);
  const [rechecking, setRechecking] = useState(false);
  const [refreshingRuntime, setRefreshingRuntime] = useState(false);
  const [openingPane, setOpeningPane] = useState<SystemPrivacyPane | null>(null);
  const [dragTarget, setDragTarget] = useState<SystemPermissionDragTarget | null>(null);
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);
  const [error, setError] = useState("");

  const refreshAbortRef = useRef<AbortController | null>(null);
  const runtimeAbortRef = useRef<AbortController | null>(null);
  const autoRefreshedRef = useRef(false);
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

  const initialScope = useMemo(() => computerSnapshotScope(api.host, effectiveHostKey), [api.host, effectiveHostKey]);
  const syncHostSnapshot = useCallback(
    (st: ComputerStatus, list?: ComputerTarget[]) => {
      const scope = computerSnapshotScope(api.host, effectiveHostKey);
      if (!scope || (initialScope && initialScope !== scope)) return;
      useComputerDestStore.getState().setHostSnapshot(effectiveHostKey, {
        scope,
        status: st,
        targets: st.ready ? (list ?? []) : [],
        loading: false,
        error: null,
        updatedAt: Date.now(),
      });
    },
    [api.host, effectiveHostKey, initialScope],
  );

  const applyStatusAndTargets = useCallback(
    (st: ComputerStatus, list: ComputerTarget[] | null, opts?: { autoAdvance?: boolean }) => {
      setStatus(st);
      if (list) {
        setTargets(list);
        setSelection((previous) =>
          previous ? (list.find((target) => sameComputerTarget(target, previous)) ?? null) : null,
        );
        setTargetKind((kind) => (list.some((target) => target.kind === kind) ? kind : (list[0]?.kind ?? "window")));
      }
      syncHostSnapshot(st, list ?? undefined);
      if (!st.ready) {
        setStep(0);
        setHighest(0);
        setSelection(null);
        setTargetKind("window");
      } else if (opts?.autoAdvance) {
        setStep(1);
        setHighest(1);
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
        const list = st.ready ? await computer.listTargets({ signal: controller.signal }) : null;
        if (!mountedRef.current || controller.signal.aborted) return null;
        applyStatusAndTargets(st, list, { autoAdvance: initialStep !== "perms" });
        return st;
      } catch (err) {
        if (!mountedRef.current || controller.signal.aborted) return null;
        setSelection(null);
        setTargets([]);
        setError(computerReadError(err, t));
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
    // A discarded mount must not start an extra Host request.
    let active = true;
    queueMicrotask(() => {
      if (active) void refreshAll();
    });
    return () => {
      active = false;
      refreshAbortRef.current?.abort();
    };
  }, [refreshAll]);

  const hostOs = resolveComputerHostOs(status?.platform, isRemoteHost);
  const osCopy = COMPUTER_OS_COPY[hostOs];
  const permsMissing = status?.status === "permissions-required" && !status.ready;
  const axGranted = status?.permissions?.accessibility ?? status?.ready ?? false;
  const srGranted = status?.permissions?.screenRecording ?? status?.ready ?? false;
  const missingPanes: SystemPrivacyPane[] = [];
  if (permsMissing && status.permissions) {
    if (!axGranted) missingPanes.push("accessibility");
    if (!srGranted) missingPanes.push("screen_recording");
  }
  const sysPermAdapter =
    step === 0 &&
    canManageLocalPermissions &&
    hostOs === "darwin" &&
    missingPanes.length > 0 &&
    api.platform.systemPermissions?.openDragGuide
      ? api.platform.systemPermissions
      : undefined;
  const nativeGuide = useNativePermissionGuide(sysPermAdapter);
  const guideActive =
    nativeGuide.guideState.active &&
    nativeGuide.guideState.pane !== null &&
    missingPanes.includes(nativeGuide.guideState.pane);
  const canOpenSystemSettings =
    canManageLocalPermissions &&
    (Boolean(sysPermAdapter) || typeof api.platform.openSystemPrivacySettings === "function");
  const canRefreshRuntime = canManageLocalPermissions && typeof api.platform.refreshComputerRuntime === "function";

  useEffect(() => {
    // The full privacy snapshot is only needed to label an active drag guide.
    if (!sysPermAdapter || !guideActive) {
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
  }, [sysPermAdapter, guideActive]);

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
    if (step !== 0 || status?.ready || refreshingRuntime || !status?.status) return;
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
    // Only an OS grant can change while the dialog is open. Avoid polling
    // an absent driver indefinitely, but recheck when the user returns.
    const id = status.status === "permissions-required" ? setInterval(pollOnce, 1500) : undefined;
    window.addEventListener("focus", pollOnce);
    return () => {
      alive = false;
      clearInterval(id);
      window.removeEventListener("focus", pollOnce);
      inflight?.abort();
    };
  }, [applyStatusAndTargets, computer, refreshingRuntime, status?.ready, status?.status, step]);

  const steps = useMemo(
    () => [
      { id: "perms", label: t("computer.wizard.stepPerms") },
      { id: "target", label: t("computer.wizard.stepTarget") },
    ],
    [t],
  );

  const openSystemPrivacy = async (pane: SystemPrivacyPane) => {
    if (openingPane || !canOpenSystemSettings) return;
    setError("");
    setOpeningPane(pane);
    try {
      if (sysPermAdapter && missingPanes.includes(pane)) {
        const opened = await nativeGuide.launchGuide(pane, missingPanes);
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

  const chooseScope = Boolean(
    liveSubMode &&
      targets.some((target) => target.kind === "window") &&
      targets.some((target) => target.kind === "display"),
  );
  const visibleTargets = chooseScope ? targets.filter((target) => target.kind === targetKind) : targets;
  const canStart = !loading && status?.ready && selection && visibleTargets.includes(selection);
  const needsTargets = Boolean(liveSubMode && step === 1 && !loading && !targets.length);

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

    if (needsTargets) {
      await refreshAll({ fresh: true });
      return;
    }
    if (!canStart || !selection || submitting.current) return;
    submitting.current = true;
    let enabledHere = false;
    let liveSettings: ComputerLiveSettings | undefined;
    const stillCurrent = () => {
      if (!mountedRef.current) return false;
      if (!isLiveEntryCurrent || isLiveEntryCurrent()) return true;
      const reason = t("computer.liveEntry.changed");
      api.overlays.toast(enabledHere ? t("computer.liveEntry.enabled", { reason }) : reason, { kind: "err" });
      close();
      return false;
    };
    setBusy(true);
    setError("");
    try {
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
      if (liveSubMode && onSelectLiveTarget) {
        await onSelectLiveTarget(selection);
        close();
        return;
      }
      // The final Share action is the opt-in. Opening or cancelling the
      // picker must never change the Host's policy or share a display.
      if (liveSubMode) {
        if (!stillCurrent()) return;
        const settings = await computer.getSettings();
        if (!stillCurrent()) return;
        liveSettings = settings.live;
        if (!settings.live.enabled) {
          if (isRemoteHost) {
            setError(t("computer.liveEntry.remoteDisabled"));
            return;
          }
          const updated = await computer.updateSettings({ ...settings, live: { ...settings.live, enabled: true } });
          enabledHere = updated.live.enabled;
          liveSettings = updated.live;
          if (!stillCurrent()) return;
          if (!enabledHere) {
            setError(t("computer.liveEntry.remoteDisabled"));
            return;
          }
        }
      }
      const currentHost = api.host.getState();
      const effectiveLiveDraft =
        liveSubMode && !agentId && !liveDraft && resolvedWorkspaceId
          ? defaultLiveDraft({
              workspaceId: resolvedWorkspaceId,
              executors: api.host.executorsForWorkspace?.(resolvedWorkspaceId) ?? currentHost.executors,
              prefs: readComposerMemory(api, resolvedWorkspaceId),
              permissionPrefs,
            })
          : liveDraft;
      const session = await computer.openSession(selection.id, {
        ...(hostKey ? { hostKey } : {}),
        workspaceId: resolvedWorkspaceId,
        ...(liveSubMode && agentId ? { agentId } : {}),
        ...(liveSubMode ? { mode: "live", liveSubMode } : {}),
      });
      if (liveSubMode && !stillCurrent()) return;
      if (
        liveSubMode &&
        effectiveLiveDraft &&
        session.workspaceId === effectiveLiveDraft.workspaceId &&
        !session.agentId
      ) {
        useComputerDestStore.getState().setLiveDraft(session.id, effectiveLiveDraft);
      }
      close();
      if (onOpened) onOpened(session);
      else api.openTab(computerKey(session.id), { dest: "workbench", ...(paneId ? { paneId } : { beside: true }) });
      if (liveSubMode) {
        const agent = currentHost.agents.find(
          (a) => a.id === session.agentId && a.workspaceId === session.workspaceId && !a.archived && !a.nativeSubagent,
        );
        const recipient = agent ?? (!session.agentId ? effectiveLiveDraft : undefined);
        const executors = session.workspaceId
          ? (api.host.executorsForWorkspace?.(session.workspaceId) ?? currentHost.executors)
          : currentHost.executors;
        const executor = executors.find((item) => item.id === recipient?.executor);
        // Leave the viewer in preview when no model has been selected.
        if (
          !liveModelSelected(executor, recipient?.model) &&
          !(liveSettings?.allowRealtimeModelDirect && (await hasLiveProvider(computer)))
        )
          return;
        // Keep the selected session available for a retry if the engine
        // cannot start. The visible stage owns the single Desktop capsule.
        try {
          const opts = liveStartOptions(api, session.workspaceId, liveSettings);
          const loop = await (opts.instructions || opts.maxFps
            ? computer.startLiveLoop?.(session.id, opts)
            : computer.startLiveLoop?.(session.id));
          if (!loop?.running || loop.state === "error") {
            api.overlays.toast(t("computer.wizard.liveStartFailed"), { kind: "err" });
          } else {
            warmLiveAgent(api.host, session, loop);
          }
        } catch (err) {
          api.overlays.toast(formatUserError(err, t), { kind: "err" });
        }
      }
    } catch (err) {
      if (mountedRef.current) {
        const reason = formatUserError(err, t);
        setError(enabledHere ? t("computer.liveEntry.enabled", { reason }) : reason);
      }
    } finally {
      submitting.current = false;
      if (mountedRef.current) setBusy(false);
    }
  }

  // Name the actual project and standard recipient. Realtime routing is
  // resolved at connection time by the Host, never inferred from credentials.
  const context = liveSubMode && !onSelectLiveTarget ? api.host.getState() : null;
  const workspace = context?.workspaces.find((w) => w.id === workspaceId);
  const device = context?.hostSources?.find((s) => s.key === effectiveHostKey)?.name ?? context?.host?.name;
  const scope = [
    ...new Set([device, context?.projects.find((p) => p.id === workspace?.projectId)?.name, workspace?.name]),
  ]
    .filter(Boolean)
    .join(" · ");
  const selectedAgent = context?.agents.find((a) => a.id === agentId && a.workspaceId === workspaceId);
  const requestedExecutor = selectedAgent?.executor ?? liveDraft?.executor;
  const catalog =
    context && workspaceId ? (api.host.executorsForWorkspace?.(workspaceId) ?? context.executors) : context?.executors;
  const selectedExecutor = catalog?.find((e) => e.id === requestedExecutor);
  const unsupported =
    requestedExecutor &&
    (!selectedExecutor || !supportsLiveObservations(requestedExecutor, selectedExecutor.capabilities));
  const recipient = [
    ...new Set([selectedExecutor?.name, selectedAgent?.title ?? liveDraft?.model].filter(Boolean)),
  ].join(" · ");
  const isCheckingInitial = loading && !status;
  const daemonOffline = Boolean(status && !status.ready && !permsMissing);
  const driverMissing = status?.status === "not-installed" || status?.status === "unsupported";
  const restartRequired = Boolean(status?.permissions?.restartRequired);

  const permissionRows = [
    {
      pane: "accessibility",
      granted: axGranted,
      title: osCopy.permAccessibility,
      detail: osCopy.permAccessibilityDesc,
    },
    {
      pane: "screen_recording",
      granted: srGranted,
      title: osCopy.permScreenRecording,
      detail: osCopy.permScreenRecordingDesc,
    },
  ] as const;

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
              ? t("computer.wizard.daemonUnavailable")
              : null;

  const form = useLivePickerFocus(Boolean(liveSubMode) && !loading);
  return (
    <form ref={form} className="wiz-form" onSubmit={(e) => void submit(e)}>
      {!liveSubMode ? (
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
      ) : null}

      {step === 0 ? (
        <WizardStep stepKey="perms">
          <WizardHead
            title={t(
              driverMissing
                ? "computer.dest.serviceNotInstalled"
                : daemonOffline
                  ? "computer.dest.serviceOffline"
                  : osCopy.permsHead,
            )}
            sub={t(
              driverMissing
                ? "computer.dest.serviceNotInstalledBody"
                : daemonOffline
                  ? "computer.dest.serviceOfflineBody"
                  : osCopy.permsSub,
            )}
            badge={
              !daemonOffline && canManageLocalPermissions && api.platform.systemPermissions ? (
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
          {!driverMissing ? (
            <div className="comp-perm-list">
              {permissionRows.map(({ pane, granted, title, detail }) => {
                if (liveSubMode && sysPermAdapter && granted) return null;
                const state = isCheckingInitial ? "checking" : daemonOffline ? "unknown" : granted ? "ok" : "missing";
                return (
                  <div
                    key={pane}
                    className="comp-perm-card"
                    data-ok={state === "ok" ? "true" : "false"}
                    data-state={state}
                  >
                    <span className="comp-perm-light" aria-hidden="true" />
                    <div className="comp-perm-copy">
                      <b>{t(title)}</b>
                      <span>{t(detail)}</span>
                    </div>
                    <span className={`tag${state === "ok" ? " ok" : state === "missing" ? " att" : ""}`}>
                      {state === "checking"
                        ? t("computer.wizard.permChecking")
                        : state === "unknown"
                          ? "—"
                          : t(granted ? "computer.wizard.permGranted" : "computer.wizard.permMissing")}
                    </span>
                    {permsMissing && !granted && canOpenSystemSettings ? (
                      <button
                        type="button"
                        className="btn sm"
                        disabled={openingPane !== null || refreshingRuntime}
                        aria-busy={openingPane === pane || undefined}
                        onClick={() => void openSystemPrivacy(pane)}
                      >
                        {t(osCopy.openSettings)}
                      </button>
                    ) : null}
                  </div>
                );
              })}
            </div>
          ) : null}
          {sysPermAdapter && dragTarget && guideActive ? (
            <PermissionGuideLiveStrip
              adapter={sysPermAdapter}
              dragTarget={dragTarget}
              paneIds={missingPanes}
              guide={{ ...nativeGuide, guideState: { ...nativeGuide.guideState, queue: missingPanes } }}
            />
          ) : null}
          {step0Notice && !driverMissing ? (
            <div className="notice">
              <Icon name="info" cls="sm" />
              <span>{step0Notice}</span>
            </div>
          ) : null}
        </WizardStep>
      ) : (
        <WizardStep stepKey="target" cls={liveSubMode ? "comp-live-picker" : undefined}>
          <WizardHead
            title={t("computer.wizard.targetHead")}
            sub={
              needsTargets
                ? undefined
                : t(
                    liveSubMode === "guide"
                      ? "computer.wizard.liveGuideHint"
                      : liveSubMode === "act"
                        ? "computer.wizard.liveActHint"
                        : "computer.wizard.targetSub",
                  )
            }
            badge={
              needsTargets ? undefined : (
                <button
                  type="button"
                  className="btn xs ghost"
                  disabled={loading || busy}
                  onClick={() => void refreshAll({ fresh: true })}
                >
                  <Icon name="reload" cls="xs" />
                  <span>{t("computer.wizard.refreshTargets")}</span>
                </button>
              )
            }
          />
          {liveSubMode && (scope || chooseScope) ? (
            <div className="comp-live-scope">
              {context && scope ? (
                <div className="comp-live-context" data-testid="computer-live-context">
                  <Icon name="folder" cls="sm" />
                  <span>{scope}</span>
                </div>
              ) : null}
              {chooseScope ? (
                <Seg
                  label={t("computer.wizard.stepTarget")}
                  value={targetKind}
                  options={[
                    ["window", t("computer.dest.windows")],
                    ["display", t("computer.wizard.fullDisplay")],
                  ]}
                  disabled={busy || loading}
                  onChange={(kind) => {
                    if (kind === targetKind) return;
                    setSelection(null);
                    setTargetKind(kind);
                  }}
                />
              ) : null}
            </div>
          ) : null}
          <div className="wiz-scroll" key={targetKind} aria-busy={loading}>
            {isCheckingInitial ? (
              <span className="notice" role="status">
                {t("computer.wizard.permChecking")}
              </span>
            ) : null}
            <div className="comp-wiz-targets">
              <WizardOptionGroup
                mode="radio"
                layout={visibleTargets.length === 1 ? "stack" : "grid"}
                label={t("computer.wizard.stepTarget")}
              >
                {visibleTargets.map((target) => (
                  <WizardOptionCard
                    key={target.id}
                    mode="radio"
                    icon={target.kind === "window" ? "panels" : "monitor"}
                    title={targetTitle(target, t)}
                    description={[
                      target.appName !== target.label ? target.appName : null,
                      `${Math.round(target.bounds.width)}×${Math.round(target.bounds.height)}`,
                      target.kind === "window" && target.onCurrentSpace ? t("computer.wizard.currentSpace") : null,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                    badge={
                      liveSubMode && target.kind === "window"
                        ? undefined
                        : t(
                            target.kind === "display"
                              ? "computer.wizard.fullDisplay"
                              : target.backgroundCapable
                                ? "computer.wizard.bgCapable"
                                : "computer.wizard.fgOnly",
                          )
                    }
                    selected={selection === target}
                    disabled={busy || loading}
                    onSelect={() => setSelection(target)}
                  />
                ))}
              </WizardOptionGroup>
            </div>
            {!loading && !error && targets.length === 0 ? (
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
        left={
          context && step === 1 && targets.length > 0 ? (
            <p className="comp-live-disclosure" role="status">
              {unsupported
                ? t("computer.liveTask.unsupported")
                : recipient
                  ? t("computer.liveEntry.recipient", { agent: recipient })
                  : t("computer.liveEntry.noAgent")}
              {!isRemoteHost ? <> {t("computer.liveEntry.enable")}</> : null}
            </p>
          ) : null
        }
        onBack={!liveSubMode && step > 0 ? () => setStep(0) : undefined}
        backDisabled={busy}
        onCancel={close}
        cancelDisabled={busy}
        primaryLabel={
          step === 0
            ? rechecking || refreshingRuntime
              ? t("computer.wizard.rechecking")
              : status?.ready
                ? t("wizard.next")
                : t("computer.wizard.recheck")
            : needsTargets
              ? t("computer.wizard.refreshTargets")
              : liveSubMode
                ? t("computer.wizard.shareLive")
                : t("computer.wizard.startSession")
        }
        primaryArrow={step === 0 && !rechecking && !refreshingRuntime}
        primaryDisabled={busy || rechecking || refreshingRuntime || (step === 1 && !needsTargets && !canStart)}
      />
    </form>
  );
}
