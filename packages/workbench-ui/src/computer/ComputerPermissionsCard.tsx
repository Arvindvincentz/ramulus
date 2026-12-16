// Shared OS Computer Permissions readiness card & hook (reused by Companion sidebar, Computer Hub, etc.).
// Inspects macOS Accessibility + Screen Recording grants and Host Computer runtime status,
// auto-rechecks on window focus, hides quietly when healthy (`hideWhenReady`), and guides setup step-by-step.
import "./computer.css";
import type { ComputerStatus } from "@ramulus/client";
import { useCallback, useEffect, useRef, useState } from "react";
import { useHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import type { SystemPermissionEntry, SystemPermissionId, SystemPermissionsSnapshot } from "../platform.ts";
import { useNativePermissionGuide } from "../settings/PermissionGuideBanner.tsx";
import { reconcileSystemPermissions } from "../settings/permission-reconcile.ts";
import { useShell } from "../shell/context.ts";
import { triggerHaptic } from "../shell/environment.ts";

export interface ComputerPermissionsCardProps {
  compact?: boolean | undefined;
  /** When true, renders nothing once permissions are granted and runtime needs no attention. */
  hideWhenReady?: boolean | undefined;
}

export interface ComputerReadinessState {
  available: boolean;
  loading: boolean;
  ready: boolean;
  hasPermsData: boolean;
  accGranted: boolean;
  scrGranted: boolean;
  grantedCount: number;
  allGranted: boolean;
  appRestartRequired: boolean;
  restartRequired: boolean;
  driverUnavailable: boolean;
  needsAttention: boolean;
  snapshot: SystemPermissionsSnapshot | null;
  computerStatus: ComputerStatus | null;
  entryFor: (id: SystemPermissionId) => SystemPermissionEntry | null;
  recheck: (opts?: { manual?: boolean }) => Promise<void>;
}

const COMPUTER_PERM_ITEMS = [
  {
    id: "accessibility" as const satisfies SystemPermissionId,
    icon: "hand" as const,
    labelKey: "companion.computer.perm.accessibility" as const,
    descKey: "companion.computer.perm.accessibilityDesc" as const,
  },
  {
    id: "screen_recording" as const satisfies SystemPermissionId,
    icon: "monitor" as const,
    labelKey: "companion.computer.perm.screenRecording" as const,
    descKey: "companion.computer.perm.screenRecordingDesc" as const,
  },
] as const;

export function useComputerReadiness(): ComputerReadinessState {
  const api = useShell();
  const connection = useHostTree((s) => s.connection);
  const sysPerm = api.platform.systemPermissions;
  const computerClient = api.host.client.computer;

  const [snapshot, setSnapshot] = useState<SystemPermissionsSnapshot | null>(null);
  const [computerStatus, setComputerStatus] = useState<ComputerStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const revRef = useRef(0);

  const recheck = useCallback(
    async (opts?: { manual?: boolean }) => {
      if (!sysPerm && (!computerClient || connection !== "live")) return;
      const rev = ++revRef.current;
      if (opts?.manual) setLoading(true);
      try {
        const [nextSnap, nextComp] = await Promise.all([
          sysPerm ? sysPerm.inspect().catch(() => null) : Promise.resolve(null),
          computerClient && connection === "live"
            ? computerClient.status(undefined, { fresh: true }).catch(() => null)
            : Promise.resolve(null),
        ]);
        if (revRef.current !== rev) return;
        if (nextSnap) setSnapshot(nextSnap);
        if (nextComp) setComputerStatus(nextComp);
      } finally {
        if (revRef.current === rev) setLoading(false);
      }
    },
    [computerClient, connection, sysPerm],
  );

  useEffect(() => {
    void recheck();
    const onFocus = () => void recheck();
    const onVis = () => {
      if (document.visibilityState === "visible") void recheck();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVis);
    return () => {
      revRef.current += 1;
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [recheck]);

  const reconciled = reconcileSystemPermissions(snapshot, computerStatus);
  const entryFor = useCallback(
    (id: SystemPermissionId): SystemPermissionEntry | null => reconciled.entriesById.get(id) ?? null,
    [reconciled],
  );

  const { hasPermsData, accGranted, scrGranted } = reconciled;
  const grantedCount = Number(accGranted) + Number(scrGranted);
  const allGranted = hasPermsData ? grantedCount === 2 : Boolean(computerStatus?.ready);
  const appRestartRequired =
    reconciled.appRestartNeeded &&
    (reconciled.entriesById.get("accessibility")?.detail === "restart_required" ||
      reconciled.entriesById.get("screen_recording")?.detail === "restart_required");
  const restartRequired = reconciled.computerRestartNeeded || appRestartRequired;
  const driverUnavailable =
    computerStatus !== null &&
    (computerStatus.status === "not-installed" ||
      computerStatus.status === "unavailable" ||
      computerStatus.status === "unsupported");
  const available = Boolean(sysPerm || computerStatus);
  const ready = available && allGranted && !restartRequired && !driverUnavailable;
  const needsAttention = available && (!allGranted || restartRequired || driverUnavailable);

  return {
    available,
    loading,
    ready,
    hasPermsData,
    accGranted,
    scrGranted,
    grantedCount,
    allGranted,
    appRestartRequired,
    restartRequired,
    driverUnavailable,
    needsAttention,
    snapshot,
    computerStatus,
    entryFor,
    recheck,
  };
}

export function ComputerPermissionsCard({ compact = false, hideWhenReady = false }: ComputerPermissionsCardProps) {
  const api = useShell();
  const t = useT();
  const sysPerm = api.platform.systemPermissions;
  const nativeGuide = useNativePermissionGuide(sysPerm);
  const state = useComputerReadiness();

  const [pendingId, setPendingId] = useState<SystemPermissionId | null>(null);
  const [refreshingRuntime, setRefreshingRuntime] = useState(false);

  if (!state.available) return null;
  if (hideWhenReady && state.ready) return null;

  const nextStepId: SystemPermissionId | null = !state.accGranted
    ? "accessibility"
    : !state.scrGranted
      ? "screen_recording"
      : null;

  const handleGrant = async (id: SystemPermissionId) => {
    if (!sysPerm || pendingId) return;
    triggerHaptic(api.platform, api.ui, "selection");
    setPendingId(id);
    try {
      if (
        typeof sysPerm.openDragGuide === "function" &&
        state.snapshot?.platform === "darwin" &&
        (id === "accessibility" || id === "screen_recording")
      ) {
        await nativeGuide.launchGuide(id, ["accessibility", "screen_recording"]);
        await state.recheck();
        return;
      }
      const entry = state.entryFor(id);
      if (entry?.canRequest) {
        await sysPerm.request(id);
      } else {
        await sysPerm.openSettings(id);
      }
      await state.recheck();
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    } finally {
      setPendingId(null);
    }
  };

  const handleRefreshRuntime = async () => {
    if (refreshingRuntime) return;
    setRefreshingRuntime(true);
    try {
      if (state.appRestartRequired && typeof sysPerm?.relaunchApp === "function") {
        const ok = await api.overlays.confirm({
          title: t("sysPerm.relaunchConfirmTitle"),
          body: t("sysPerm.relaunchConfirmBody"),
          ok: t("sysPerm.act.relaunch"),
        });
        if (!ok) return;
        await sysPerm.relaunchApp();
        return;
      }
      if (typeof api.platform.refreshComputerRuntime === "function") {
        await api.platform.refreshComputerRuntime();
        api.overlays.toast(t("companion.computer.perm.runtimeRefreshed"), { kind: "ok" });
      } else if (typeof sysPerm?.relaunchApp === "function") {
        await sysPerm.relaunchApp();
      }
      await state.recheck({ manual: true });
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    } finally {
      setRefreshingRuntime(false);
    }
  };

  return (
    <section
      className={`companion-comp-perm-card${compact ? " is-compact" : ""}${state.ready ? " is-ready" : ""}`}
      aria-label={t("companion.computer.perm.title")}
    >
      <div className="companion-comp-perm-head">
        <div className="companion-comp-perm-title-group">
          <span className={`companion-comp-perm-badge${state.ready ? " is-ok" : " is-att"}`} aria-hidden="true">
            <Icon name={state.ready ? "check" : "shield"} cls="xs" />
          </span>
          <div className="companion-comp-perm-titles">
            <b>{t("companion.computer.perm.title")}</b>
            {state.computerStatus?.platform ? (
              <span className="companion-comp-perm-sub">{state.computerStatus.platform}</span>
            ) : null}
          </div>
        </div>
        <div className="companion-comp-perm-head-right">
          {state.hasPermsData ? (
            <span className={`pill${state.allGranted ? " ok" : " att"} num`}>{state.grantedCount}/2</span>
          ) : state.computerStatus ? (
            <span className={`pill${state.computerStatus.ready ? " ok" : " att"}`}>
              {t(
                state.computerStatus.ready
                  ? "companion.computer.perm.readyBadge"
                  : "companion.computer.perm.needsSetup",
              )}
            </span>
          ) : null}
          <button
            type="button"
            className="ibtn sm"
            disabled={state.loading}
            aria-label={t("companion.computer.perm.recheck")}
            data-tip={t("companion.computer.perm.recheck")}
            onClick={() => void state.recheck({ manual: true })}
          >
            {state.loading ? <span className="spin" /> : <Icon name="reload" cls="xs" />}
          </button>
        </div>
      </div>

      {state.hasPermsData ? (
        <>
          <div className="companion-comp-perm-segments" aria-hidden="true">
            <span
              className="companion-comp-perm-seg"
              data-filled={state.grantedCount >= 1 ? "true" : undefined}
              data-done={state.allGranted ? "true" : undefined}
            />
            <span
              className="companion-comp-perm-seg"
              data-filled={state.grantedCount >= 2 ? "true" : undefined}
              data-done={state.allGranted ? "true" : undefined}
            />
          </div>

          <ol className="companion-comp-perm-list">
            {COMPUTER_PERM_ITEMS.map((item, idx) => {
              const granted = item.id === "accessibility" ? state.accGranted : state.scrGranted;
              const isCurrent = !granted && nextStepId === item.id;
              const entry = state.entryFor(item.id);
              const isBusy = pendingId === item.id;
              const canAct = Boolean(sysPerm && (entry?.canRequest || entry?.canOpenSettings || !entry));
              return (
                <li
                  key={item.id}
                  className="companion-comp-perm-row"
                  data-state={granted ? "done" : isCurrent ? "current" : "upcoming"}
                  data-granted={granted ? "true" : undefined}
                >
                  <span className="companion-comp-perm-step-node num" aria-hidden="true">
                    {granted ? <Icon name="check" cls="xs" /> : idx + 1}
                  </span>
                  <div className="companion-comp-perm-row-copy">
                    <b>{t(item.labelKey)}</b>
                    {!compact || isCurrent ? <span>{t(item.descKey)}</span> : null}
                  </div>
                  <div className="companion-comp-perm-row-act">
                    {granted ? (
                      <span className="pill ok">
                        <Icon name="check" cls="xs" />
                        <span>{t("companion.computer.perm.granted")}</span>
                      </span>
                    ) : canAct ? (
                      <button
                        type="button"
                        className={`btn xs${isCurrent ? " primary" : ""}`}
                        disabled={Boolean(pendingId)}
                        onClick={() => void handleGrant(item.id)}
                      >
                        {isBusy ? <span className="spin" /> : <Icon name="chev" cls="xs" />}
                        <span>
                          {t(
                            entry?.canRequest
                              ? "companion.computer.perm.grant"
                              : "companion.computer.perm.openSettings",
                          )}
                        </span>
                      </button>
                    ) : (
                      <span className="pill att">{t("companion.computer.perm.missing")}</span>
                    )}
                  </div>
                </li>
              );
            })}
          </ol>
        </>
      ) : null}

      {state.driverUnavailable && state.computerStatus?.message ? (
        <div className="companion-comp-perm-note" data-tone="att" role="status">
          <Icon name="info" cls="xs" />
          <span>{state.computerStatus.message}</span>
        </div>
      ) : null}

      {state.restartRequired ? (
        <div className="companion-comp-perm-note" data-tone="att" role="status">
          <Icon name="reload" cls="xs" />
          <span>{t(state.appRestartRequired ? "sysPerm.appRelaunchNote" : "companion.computer.perm.restartHint")}</span>
          {typeof api.platform.refreshComputerRuntime === "function" || typeof sysPerm?.relaunchApp === "function" ? (
            <button
              type="button"
              className="btn xs primary"
              disabled={refreshingRuntime}
              onClick={() => void handleRefreshRuntime()}
            >
              {refreshingRuntime ? <span className="spin" /> : <Icon name="reload" cls="xs" />}
              <span>
                {t(
                  state.appRestartRequired && typeof sysPerm?.relaunchApp === "function"
                    ? "sysPerm.act.relaunch"
                    : "companion.computer.perm.refreshRuntime",
                )}
              </span>
            </button>
          ) : null}
        </div>
      ) : null}

      {!state.allGranted && sysPerm ? (
        <div className="companion-comp-perm-foot">
          <button type="button" className="btn xs ghost" onClick={() => api.openSettings("systemPermissions")}>
            <Icon name="shield" cls="xs" />
            <span>{t("companion.computer.perm.openAllPermissions")}</span>
          </button>
        </div>
      ) : null}
    </section>
  );
}
