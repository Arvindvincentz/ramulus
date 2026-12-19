// Settings › General › Worktree auto-discovery:
// Clean, unified Host-wide discovery mode (with safe Auto-add backlog guard),
// discovery scope, legacy watcher recovery, and conditional ignored-path restore list.
import {
  DEFAULT_HOST_WORKTREE_DISCOVERY_SETTINGS,
  type HostWorktreeDiscoverySettings,
  type HostWorktreeDiscoverySettingsUpdate,
  sanitizeHostWorktreeDiscoverySettings,
  type WorktreeDiscoveryMode,
} from "@ramulus/core";
import { useMemo, useState } from "react";
import { formatUserError } from "../errors.ts";
import { useHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { formatWorkspacePath } from "../model/tree.ts";
import { useShell } from "../shell/context.ts";
import { triggerHaptic } from "../shell/environment.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { deviceCapabilityReason } from "../workbench/actions.tsx";
import { useWorktreeDiscovery } from "../workbench/model/worktree-telemetry.ts";
import { HostPicker, Row, Seg, SetSection, useSavedFlash } from "./controls.tsx";

export function WorktreeDiscoverySection() {
  const api = useShell();
  const t = useT();
  const hostSources = useHostTree((s) => s.hostSources);
  const connection = useHostTree((s) => s.connection);
  const singleSettings = useHostTree((s) => s.worktreeDiscoverySettings);
  const byHost = useHostTree((s) => s.worktreeDiscoverySettingsByHost);
  const [saved, markSaved] = useSavedFlash();
  const [busy, setBusy] = useState(false);
  const [pendingAutoConfirm, setPendingAutoConfirm] = useState(false);

  const enabledSources = useMemo(() => (hostSources ?? []).filter((s) => s.enabled), [hostSources]);
  const defaultHostKey = useMemo(
    () => enabledSources.find((s) => s.local)?.key ?? enabledSources[0]?.key ?? "",
    [enabledSources],
  );
  const [selectedHostKey, setSelectedHostKey] = useState<string>("");
  const activeHostKey =
    selectedHostKey && enabledSources.some((s) => s.key === selectedHostKey) ? selectedHostKey : defaultHostKey;
  const activeSource = enabledSources.find((s) => s.key === activeHostKey);

  const currentSettings = useMemo<HostWorktreeDiscoverySettings>(() => {
    if (activeSource && byHost) {
      const s = byHost[activeSource.key] ?? (activeSource.host?.id ? byHost[activeSource.host.id] : undefined);
      if (s) return s;
    }
    return singleSettings ?? DEFAULT_HOST_WORKTREE_DISCOVERY_SETTINGS;
  }, [activeSource, byHost, singleSettings]);

  const isOnline = activeSource ? activeSource.connection === "live" : connection === "live";
  const capReason = deviceCapabilityReason(t, activeSource, "operate");
  const canEdit = Boolean(api.host.client.updateWorktreeDiscoverySettings && isOnline && !capReason);

  const discovery = useWorktreeDiscovery(isOnline);

  const pendingCandidateCount = useMemo(() => {
    const list = discovery.data?.projects ?? [];
    const targetHostId = activeSource?.host?.id;
    let total = 0;
    for (const proj of list) {
      if (targetHostId && proj.hostId !== targetHostId) continue;
      total += proj.candidates.length;
    }
    return total;
  }, [activeSource?.host?.id, discovery.data?.projects]);

  if (!api.host.client.updateWorktreeDiscoverySettings) return null;

  const persist = async (patch: Partial<HostWorktreeDiscoverySettingsUpdate>, flashKey: string) => {
    const updateFn = api.host.client.updateWorktreeDiscoverySettings;
    if (!updateFn || !canEdit || busy) return;
    const { adoptExisting, ...rest } = patch;
    const sanitized = sanitizeHostWorktreeDiscoverySettings({ ...currentSettings, ...rest });
    setBusy(true);
    try {
      await updateFn(
        { ...sanitized, ...(adoptExisting !== undefined ? { adoptExisting } : {}) },
        undefined,
        activeHostKey ? { hostKey: activeHostKey } : undefined,
      );
      setPendingAutoConfirm(false);
      markSaved(flashKey);
      void discovery.refresh(true);
    } catch (err) {
      api.overlays.toast(formatUserError(err, t), { kind: "err" });
    } finally {
      setBusy(false);
    }
  };

  const handleModeChange = (mode: WorktreeDiscoveryMode) => {
    if (mode === currentSettings.mode && !pendingAutoConfirm) return;
    triggerHaptic(api.platform, api.ui, "selection");
    if (mode === "auto" && currentSettings.mode !== "auto" && pendingCandidateCount > 0) {
      setPendingAutoConfirm(true);
      return;
    }
    setPendingAutoConfirm(false);
    void persist({ mode }, "mode");
  };

  return (
    <SetSection
      setting="set.wtDisc.section"
      title={t("set.wtDisc.section")}
      tip={t("set.wtDisc.lead")}
      actions={
        enabledSources.length > 1 ? (
          <HostPicker
            sources={enabledSources}
            value={activeHostKey}
            onChange={(next) => {
              setPendingAutoConfirm(false);
              setSelectedHostKey(next);
            }}
          />
        ) : undefined
      }
    >
      <Row
        setting="set.wtDisc.mode"
        title={t("wt.disc.modeLabel")}
        sub={capReason || t("set.wtDisc.modeSub")}
        saved={saved === "mode"}
      >
        <Seg
          label={t("wt.disc.modeLabel")}
          value={pendingAutoConfirm ? "auto" : currentSettings.mode}
          disabled={!canEdit || busy}
          options={[
            ["off", t("wt.disc.mode.off")],
            ["suggest", t("wt.disc.mode.suggest")],
            ["auto", t("wt.disc.mode.auto")],
          ]}
          onChange={handleModeChange}
        />
      </Row>

      {pendingAutoConfirm ? (
        <div className="wt-disc-set-banner">
          <section className="wt-disc-confirm-bar" aria-label={t("wt.disc.mode.auto")}>
            <div className="wt-disc-confirm-copy">
              <Icon name="sparkles" cls="sm" />
              <span>{t("wt.disc.autoConfirmBanner", { n: pendingCandidateCount })}</span>
            </div>
            <div className="wt-disc-confirm-acts">
              <button
                type="button"
                className="btn xs primary"
                disabled={busy}
                onClick={() => void persist({ mode: "auto", adoptExisting: true }, "mode")}
              >
                <span>{t("wt.disc.autoConfirmAdd", { n: pendingCandidateCount })}</span>
              </button>
              <button
                type="button"
                className="btn xs"
                disabled={busy}
                onClick={() => void persist({ mode: "auto", adoptExisting: false }, "mode")}
              >
                <span>{t("wt.disc.autoConfirmNewOnly")}</span>
              </button>
              <button
                type="button"
                className="btn xs ghost"
                disabled={busy}
                onClick={() => setPendingAutoConfirm(false)}
              >
                <span>{t("common.cancel")}</span>
              </button>
            </div>
          </section>
        </div>
      ) : null}

      {currentSettings.mode !== "off" ? (
        <Disclosure variant="section" className="set-disc-in-group" summary={t("set.wtDisc.options")}>
          {currentSettings.watchLive !== DEFAULT_HOST_WORKTREE_DISCOVERY_SETTINGS.watchLive ? (
            <Row setting="set.wtDisc.watchLive" title={t("wt.disc.watchLive")} sub={t("wt.disc.watchLiveDesc")}>
              <button
                type="button"
                className="btn sm"
                disabled={!canEdit || busy}
                onClick={() =>
                  void persist({ watchLive: DEFAULT_HOST_WORKTREE_DISCOVERY_SETTINGS.watchLive }, "watchLive")
                }
              >
                {t("set.appearance.reset")}
              </button>
            </Row>
          ) : null}
          <Row
            setting="set.wtDisc.includeDetached"
            title={t("wt.disc.includeDetached")}
            sub={t("wt.disc.includeDetachedDesc")}
            saved={saved === "includeDetached"}
          >
            <button
              type="button"
              className="switch"
              role="switch"
              aria-checked={currentSettings.includeDetached}
              aria-label={t("wt.disc.includeDetached")}
              disabled={!canEdit || busy}
              onClick={() => {
                triggerHaptic(api.platform, api.ui, "selection");
                void persist({ includeDetached: !currentSettings.includeDetached }, "includeDetached");
              }}
            />
          </Row>
        </Disclosure>
      ) : null}

      {currentSettings.ignoredPaths.length > 0 ? (
        <Row
          setting="set.wtDisc.ignoredPaths"
          saved={saved === "ignoredPaths"}
          extra={
            <div className="wt-disc-set-pats">
              <Disclosure
                variant="pill"
                summary={t("wt.disc.ignoredSection", { n: currentSettings.ignoredPaths.length })}
              >
                <div className="wt-disc-list">
                  {currentSettings.ignoredPaths.map((p) => (
                    <div key={p} className="wt-disc-row is-muted">
                      <div className="wt-disc-row-main">
                        <div className="wt-disc-row-path">
                          <span className="mono ell" title={p}>
                            {formatWorkspacePath(p)}
                          </span>
                        </div>
                      </div>
                      <div className="wt-disc-row-acts">
                        <button
                          type="button"
                          className="btn xs ghost"
                          disabled={!canEdit || busy}
                          onClick={() =>
                            void persist(
                              { ignoredPaths: currentSettings.ignoredPaths.filter((item) => item !== p) },
                              "ignoredPaths",
                            )
                          }
                        >
                          <Icon name="reset" cls="xs" />
                          <span>{t("wt.disc.restore")}</span>
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </Disclosure>
            </div>
          }
        />
      ) : null}
    </SetSection>
  );
}
