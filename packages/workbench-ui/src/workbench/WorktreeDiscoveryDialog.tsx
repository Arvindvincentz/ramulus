// Controllable Git Worktree auto-discovery UI (unified Host-level configuration):
// - `ProjectWorktreeDiscoveryCard`: compact inline review card inside ProjectDetail
// - `openWorktreeDiscoveryDialog`: focused `.dlg.wiz` review modal with native edge-to-edge WizardFooter
import "./worktree-discovery.css";
import { newCommandId } from "@ramulus/client";
import {
  DEFAULT_HOST_WORKTREE_DISCOVERY_SETTINGS,
  type DiscoveredWorktree,
  type HostWorktreeDiscoverySettings,
  type HostWorktreeDiscoverySettingsUpdate,
  type Project,
  type ProjectWorktreeDiscovery,
  sanitizeHostWorktreeDiscoverySettings,
  type WorktreeDiscoveryMode,
} from "@ramulus/core";
import { useEffect, useMemo, useState } from "react";
import { formatUserError } from "../errors.ts";
import { runCommand, useHostTree } from "../host.tsx";
import { type T, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { formatWorkspacePath } from "../model/tree.ts";
import type { ShellApi } from "../shell/api.ts";
import { useShell } from "../shell/context.ts";
import { triggerHaptic } from "../shell/environment.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { WizardFooter } from "../ui/Wizard.tsx";
import { deviceCapabilityReason, writeClipboardText } from "./actions.tsx";
import { useProjectWorktreeDiscovery } from "./model/worktree-telemetry.ts";

export function openWorktreeDiscoveryDialog(api: ShellApi, project: Project) {
  api.overlays.dialog((close) => <WorktreeDiscoveryDialogBody project={project} close={close} />, {
    title: `${project.name} · ${api.t("wt.disc.title")}`,
    cls: "wiz wt-disc-modal",
  });
}

function modeLabel(t: T, mode: WorktreeDiscoveryMode): string {
  if (mode === "auto") return t("wt.disc.mode.auto");
  if (mode === "off") return t("wt.disc.mode.off");
  return t("wt.disc.mode.suggest");
}

function useProjectHostDiscovery(projectId: string) {
  const api = useShell();
  const singleSettings = useHostTree((s) => s.worktreeDiscoverySettings);
  const byHost = useHostTree((s) => s.worktreeDiscoverySettingsByHost);
  const source = api.host.directory?.sourceForProject(projectId);
  const settings = useMemo<HostWorktreeDiscoverySettings>(() => {
    if (source && byHost) {
      const fromHost = byHost[source.key] ?? (source.host?.id ? byHost[source.host.id] : undefined);
      if (fromHost) return fromHost;
    }
    return singleSettings ?? DEFAULT_HOST_WORKTREE_DISCOVERY_SETTINGS;
  }, [byHost, singleSettings, source]);
  return { settings, source, hostKey: source?.key };
}

function useDiscoveryActions({
  project,
  candidates,
  settings,
  hostKey,
  operateBlocked,
  onRefresh,
}: {
  project: Project;
  candidates: readonly DiscoveredWorktree[];
  settings: HostWorktreeDiscoverySettings;
  hostKey?: string | undefined;
  operateBlocked: string | false;
  onRefresh: () => Promise<unknown>;
}) {
  const api = useShell();
  const t = useT();
  const [selectedPaths, setSelectedPaths] = useState<Set<string>>(() => new Set());
  const [busyKey, setBusyKey] = useState<string | null>(null);

  useEffect(() => {
    setSelectedPaths((prev) => {
      if (prev.size === 0) return prev;
      const valid = new Set(candidates.map((c) => c.path));
      let changed = false;
      const next = new Set<string>();
      for (const p of prev) {
        if (valid.has(p)) next.add(p);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [candidates]);

  const allSelected = candidates.length > 0 && selectedPaths.size === candidates.length;
  const activeTargets = useMemo(() => {
    if (selectedPaths.size === 0) return candidates;
    return candidates.filter((c) => selectedPaths.has(c.path));
  }, [candidates, selectedPaths]);

  const toggleSelect = (path: string) => {
    setSelectedPaths((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  const toggleSelectAll = () => {
    if (allSelected) setSelectedPaths(new Set());
    else setSelectedPaths(new Set(candidates.map((c) => c.path)));
  };

  const updateHostSettings = async (patch: Partial<HostWorktreeDiscoverySettingsUpdate>): Promise<boolean> => {
    const updateFn = api.host.client.updateWorktreeDiscoverySettings;
    if (!updateFn) return false;
    const { adoptExisting, ...rest } = patch;
    const sanitized = sanitizeHostWorktreeDiscoverySettings({ ...settings, ...rest });
    try {
      await updateFn(
        { ...sanitized, ...(adoptExisting !== undefined ? { adoptExisting } : {}) },
        undefined,
        hostKey ? { hostKey } : undefined,
      );
      return true;
    } catch (err) {
      api.overlays.toast(formatUserError(err, t), { kind: "err" });
      return false;
    }
  };

  const adoptSingle = async (item: DiscoveredWorktree) => {
    if (busyKey || operateBlocked) return;
    setBusyKey(`adopt:${item.path}`);
    try {
      const res = await runCommand(
        api.host,
        "worktree.adopt",
        {
          sourceWorkspaceId: item.sourceWorkspaceId,
          path: item.path,
          name: item.suggestedName,
          projectId: project.id,
        },
        newCommandId(),
      );
      if (res.error) {
        api.overlays.toast(res.error, { kind: "err" });
      } else {
        api.overlays.toast(t("wt.delivery.adoptedToast", { name: item.suggestedName }), { kind: "ok" });
        await onRefresh();
      }
    } finally {
      setBusyKey(null);
    }
  };

  const adoptBatch = async (items: readonly DiscoveredWorktree[]): Promise<boolean> => {
    if (busyKey || operateBlocked || items.length === 0) return false;
    setBusyKey("batch-adopt");
    try {
      const res = await runCommand(
        api.host,
        "worktree.adoptBatch",
        {
          projectId: project.id,
          items: items.map((item) => ({
            sourceWorkspaceId: item.sourceWorkspaceId,
            path: item.path,
            name: item.suggestedName,
          })),
        },
        newCommandId(),
      );
      if (res.error) {
        api.overlays.toast(res.error, { kind: "err" });
        return false;
      }
      setSelectedPaths(new Set());
      api.overlays.toast(t("wt.disc.adoptedBatchToast", { n: items.length }), { kind: "ok" });
      await onRefresh();
      return true;
    } finally {
      setBusyKey(null);
    }
  };

  const setIgnored = async (paths: readonly string[], ignore: boolean) => {
    if (busyKey || operateBlocked || paths.length === 0) return;
    setBusyKey(`${ignore ? "ignore" : "restore"}:${paths[0]}`);
    try {
      const set = new Set(settings.ignoredPaths);
      for (const p of paths) {
        if (ignore) set.add(p);
        else set.delete(p);
      }
      const ok = await updateHostSettings({ ignoredPaths: [...set] });
      if (ok) {
        if (ignore) {
          setSelectedPaths((prev) => {
            if (prev.size === 0) return prev;
            const next = new Set(prev);
            for (const p of paths) next.delete(p);
            return next;
          });
          api.overlays.toast(t("wt.disc.ignoredToast", { n: paths.length }), { kind: "ok" });
        } else {
          api.overlays.toast(t("wt.disc.restoredToast"), { kind: "ok" });
        }
        await onRefresh();
      }
    } finally {
      setBusyKey(null);
    }
  };

  const canMutateSettings = Boolean(api.host.client.updateWorktreeDiscoverySettings) && !operateBlocked;

  const openRowMenu = (el: HTMLElement, item: DiscoveredWorktree) => {
    api.overlays.menu(
      el,
      [
        {
          label: t("ws.copyPath"),
          icon: "copy",
          run: () =>
            void writeClipboardText(item.path).then((ok) => {
              if (ok) api.overlays.toast(t("set.copied"), { kind: "ok" });
            }),
        },
      ],
      { align: "end" },
    );
  };

  return {
    selectedPaths,
    allSelected,
    activeTargets,
    busyKey,
    canMutateSettings,
    toggleSelect,
    toggleSelectAll,
    adoptSingle,
    adoptBatch,
    setIgnored,
    openRowMenu,
  };
}

interface DiscoveryCandidatesViewProps {
  discovery: ProjectWorktreeDiscovery | null;
  settings: HostWorktreeDiscoverySettings;
  operateBlocked: string | false;
  actions: ReturnType<typeof useDiscoveryActions>;
  showInlinePrimaryBatch?: boolean;
  emptyAction?: (() => void) | undefined;
  showEmpty?: boolean;
}

function DiscoveryCandidatesView({
  discovery,
  settings,
  operateBlocked,
  actions,
  showInlinePrimaryBatch = true,
  emptyAction,
  showEmpty = false,
}: DiscoveryCandidatesViewProps) {
  const t = useT();
  const candidates = discovery?.candidates ?? [];
  const ignored = discovery?.ignored ?? [];
  const mode = settings.mode;
  const {
    selectedPaths,
    allSelected,
    activeTargets,
    busyKey,
    canMutateSettings,
    toggleSelect,
    toggleSelectAll,
    adoptSingle,
    adoptBatch,
    setIgnored,
    openRowMenu,
  } = actions;

  const isEmpty = candidates.length === 0 && ignored.length === 0;

  if (showEmpty && (mode === "off" || isEmpty)) {
    return (
      <EmptyState
        surface="doc"
        scene="files"
        title={mode === "off" ? t("wt.disc.offSummary") : t("wt.disc.upToDate")}
        actions={
          mode === "off" && emptyAction ? (
            <button type="button" className="btn sm primary" onClick={emptyAction}>
              <Icon name="sliders" cls="xs" />
              <span>{t("wt.disc.openSettings")}</span>
            </button>
          ) : undefined
        }
      />
    );
  }

  return (
    <>
      {discovery?.autoAdoptCapped ? (
        <div className="wt-disc-notice" role="status">
          <Icon name="info" cls="sm" />
          <span>{t("wt.disc.autoCapNotice")}</span>
        </div>
      ) : null}

      {mode !== "off" && candidates.length > 0 ? (
        <div className="wt-disc-group">
          <div className="wt-disc-toolbar">
            <div className="wt-disc-toolbar-left">
              <button
                type="button"
                className="wt-disc-select-all"
                aria-pressed={allSelected}
                disabled={Boolean(busyKey)}
                onClick={toggleSelectAll}
              >
                <span className="wt-disc-check" data-checked={allSelected ? "true" : undefined} aria-hidden="true">
                  {allSelected ? <Icon name="check" cls="xs" /> : null}
                </span>
                <span>
                  {selectedPaths.size > 0
                    ? t("wt.disc.selectedCount", { n: selectedPaths.size })
                    : t("wt.disc.selectAll")}
                </span>
              </button>
            </div>
            <div className="wt-disc-toolbar-acts">
              {selectedPaths.size > 0 && canMutateSettings ? (
                <button
                  type="button"
                  className="btn xs ghost"
                  disabled={Boolean(busyKey)}
                  onClick={() => void setIgnored([...selectedPaths], true)}
                >
                  <span>{t("wt.disc.ignoreSelected")}</span>
                </button>
              ) : null}
              {showInlinePrimaryBatch ? (
                <button
                  type="button"
                  className="btn xs primary"
                  disabled={Boolean(operateBlocked) || Boolean(busyKey)}
                  onClick={() => void adoptBatch(activeTargets)}
                >
                  {busyKey === "batch-adopt" ? <span className="spin" /> : <Icon name="plus" cls="xs" />}
                  <span>
                    {selectedPaths.size > 0
                      ? t("wt.disc.addSelected", { n: activeTargets.length })
                      : t("wt.disc.addAll", { n: candidates.length })}
                  </span>
                </button>
              ) : null}
            </div>
          </div>

          <div className="wt-disc-list">
            {candidates.map((item) => {
              const checked = selectedPaths.has(item.path);
              const adopting = busyKey === `adopt:${item.path}`;
              return (
                <div key={item.path} className="wt-disc-row" data-selected={checked ? "true" : undefined}>
                  <button
                    type="button"
                    aria-pressed={checked}
                    aria-label={item.suggestedName}
                    className="wt-disc-check"
                    data-checked={checked ? "true" : undefined}
                    disabled={Boolean(busyKey)}
                    onClick={() => toggleSelect(item.path)}
                  >
                    {checked ? <Icon name="check" cls="xs" /> : null}
                  </button>
                  <span className="wt-disc-row-ic" aria-hidden="true">
                    <Icon name="branch" cls="xs" />
                  </span>
                  <div className="wt-disc-row-main">
                    <div className="wt-disc-row-top">
                      <b className="ell">{item.suggestedName}</b>
                      {item.branch && item.branch !== item.suggestedName ? (
                        <span className="tag mono">{item.branch}</span>
                      ) : null}
                      {item.detached ? <span className="tag">{t("wt.disc.detachedTag")}</span> : null}
                      {item.locked ? <span className="tag">{t("wt.disc.lockedTag")}</span> : null}
                      {item.primary ? <span className="tag">{t("wt.disc.primaryTag")}</span> : null}
                    </div>
                    <div className="wt-disc-row-path">
                      <span className="mono ell" title={item.path}>
                        {formatWorkspacePath(item.path)}
                      </span>
                    </div>
                  </div>
                  <div className="wt-disc-row-acts">
                    <button
                      type="button"
                      className="btn xs"
                      disabled={Boolean(operateBlocked) || Boolean(busyKey)}
                      onClick={() => void adoptSingle(item)}
                    >
                      {adopting ? <span className="spin" /> : <Icon name="plus" cls="xs" />}
                      <span>{t("wt.disc.addOne")}</span>
                    </button>
                    {canMutateSettings ? (
                      <button
                        type="button"
                        className="btn xs ghost"
                        disabled={Boolean(busyKey)}
                        onClick={() => void setIgnored([item.path], true)}
                      >
                        <span>{t("wt.disc.ignore")}</span>
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="ibtn"
                      aria-label={t("common.more")}
                      aria-haspopup="menu"
                      onClick={(e) => openRowMenu(e.currentTarget, item)}
                    >
                      <Icon name="more" cls="xs" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      ) : null}

      {ignored.length > 0 ? (
        <div className="wt-disc-disclosures">
          <Disclosure variant="pill" summary={t("wt.disc.ignoredSection", { n: ignored.length })}>
            <div className="wt-disc-list">
              {ignored.map((item) => (
                <div key={item.path} className="wt-disc-row is-muted">
                  <span className="wt-disc-row-ic" aria-hidden="true">
                    <Icon name="branch" cls="xs" />
                  </span>
                  <div className="wt-disc-row-main">
                    <div className="wt-disc-row-top">
                      <b className="ell">{item.suggestedName}</b>
                      {item.detached ? <span className="tag">{t("wt.disc.detachedTag")}</span> : null}
                    </div>
                    <div className="wt-disc-row-path">
                      <span className="mono ell" title={item.path}>
                        {formatWorkspacePath(item.path)}
                      </span>
                    </div>
                  </div>
                  <div className="wt-disc-row-acts">
                    {canMutateSettings ? (
                      <button
                        type="button"
                        className="btn xs ghost"
                        disabled={Boolean(busyKey)}
                        onClick={() => void setIgnored([item.path], false)}
                      >
                        <Icon name="reset" cls="xs" />
                        <span>{t("wt.disc.restore")}</span>
                      </button>
                    ) : null}
                  </div>
                </div>
              ))}
            </div>
          </Disclosure>
        </div>
      ) : null}
    </>
  );
}

/** Inline ProjectDetail card for reviewing discovered Git Worktrees under the unified Host policy. */
export function ProjectWorktreeDiscoveryCard({ project, offline = false }: { project: Project; offline?: boolean }) {
  const api = useShell();
  const t = useT();
  const workspaces = useHostTree((s) => s.workspaces);
  const projectWorkspaces = useMemo(
    () => workspaces.filter((w) => w.projectId === project.id && !w.archived && !w.unavailable),
    [project.id, workspaces],
  );
  const hasGitWorkspace = useMemo(
    () => projectWorkspaces.some((w) => Boolean(w.git?.repoKey || w.git?.gitCommonDir || w.branch !== null)),
    [projectWorkspaces],
  );

  const { settings, source, hostKey } = useProjectHostDiscovery(project.id);
  const { discovery, refreshing, forceScan, refresh } = useProjectWorktreeDiscovery(
    project.id,
    !project.personal && hasGitWorkspace && !offline,
  );
  const operateBlocked: string | false = offline
    ? t("project.offlineCached")
    : deviceCapabilityReason(t, source, "operate");

  const candidates = discovery?.candidates ?? [];
  const actions = useDiscoveryActions({
    project,
    candidates,
    settings,
    hostKey,
    operateBlocked,
    onRefresh: () => refresh(true),
  });

  const [scanning, setScanning] = useState(false);

  if (project.personal || !hasGitWorkspace) return null;

  const ignoredCount = discovery?.ignored.length ?? 0;
  const hasCandidates = settings.mode !== "off" && candidates.length > 0;
  const isCompact = !hasCandidates && ignoredCount === 0;

  const handleScan = async () => {
    if (scanning || operateBlocked || settings.mode === "off") return;
    triggerHaptic(api.platform, api.ui, "selection");
    setScanning(true);
    try {
      const fresh = await forceScan();
      const count = fresh ? fresh.candidates.length : 0;
      api.overlays.toast(count > 0 ? t("wt.disc.scanDoneToast", { n: count }) : t("wt.disc.scanCleanToast"), {
        kind: "ok",
      });
    } finally {
      setScanning(false);
    }
  };

  return (
    <section
      className={`wt-disc-card${isCompact ? " is-compact" : ""}`}
      data-mode={settings.mode}
      data-has-candidates={hasCandidates ? "true" : undefined}
      aria-label={t("wt.disc.title")}
    >
      <div className="wt-disc-head">
        <div className="wt-disc-head-left">
          <span className="wt-disc-ic" aria-hidden="true">
            <Icon name={settings.mode === "auto" ? "sparkles" : "branch"} cls="sm" />
          </span>
          <div className="wt-disc-head-copy">
            <div className="wt-disc-title-row">
              <h3>{t("wt.disc.title")}</h3>
              <span className="wt-disc-mode-pill" data-mode={settings.mode}>
                {modeLabel(t, settings.mode)}
              </span>
              {settings.mode !== "off" && settings.watchLive && (discovery?.watchingCount ?? 0) > 0 ? (
                <span className="wt-disc-live-pill">
                  <span className="wt-disc-live-dot" aria-hidden="true" />
                  <span>{t("wt.disc.watching")}</span>
                </span>
              ) : settings.mode !== "off" && !settings.watchLive ? (
                <span className="tag">{t("wt.disc.manualScanOnly")}</span>
              ) : null}
            </div>
            <div className="wt-disc-sub">
              {settings.mode === "off" ? (
                <span>{t("wt.disc.offSummary")}</span>
              ) : hasCandidates ? (
                <span>{t("wt.disc.foundCount", { n: candidates.length })}</span>
              ) : (
                <span>{t("wt.disc.upToDate")}</span>
              )}
            </div>
          </div>
        </div>

        <div className="wt-disc-head-acts">
          {settings.mode !== "off" ? (
            <button
              type="button"
              className="btn xs ghost"
              disabled={Boolean(operateBlocked) || scanning || refreshing}
              onClick={() => void handleScan()}
            >
              {scanning ? <span className="spin" /> : <Icon name="reload" cls="xs" />}
              <span>{scanning ? t("wt.disc.scanning") : t("wt.disc.scanNow")}</span>
            </button>
          ) : null}
          <button
            type="button"
            className="btn xs ghost"
            onClick={() => {
              triggerHaptic(api.platform, api.ui, "selection");
              api.openSettings("general", "set.wtDisc.section");
            }}
          >
            <Icon name="sliders" cls="xs" />
            <span>{t("wt.disc.settingsBtn")}</span>
          </button>
        </div>
      </div>

      <DiscoveryCandidatesView
        discovery={discovery}
        settings={settings}
        operateBlocked={operateBlocked}
        actions={actions}
        showInlinePrimaryBatch
      />
    </section>
  );
}

/** Focused `.dlg.wiz` modal for reviewing discovered worktrees of a single project. */
function WorktreeDiscoveryDialogBody({ project, close }: { project: Project; close: () => void }) {
  const api = useShell();
  const t = useT();

  const { settings, source, hostKey } = useProjectHostDiscovery(project.id);
  const { discovery, refreshing, forceScan, refresh } = useProjectWorktreeDiscovery(project.id, true);
  const operateBlocked = deviceCapabilityReason(t, source, "operate");
  const candidates = discovery?.candidates ?? [];
  const actions = useDiscoveryActions({
    project,
    candidates,
    settings,
    hostKey,
    operateBlocked,
    onRefresh: () => refresh(true),
  });
  const [scanning, setScanning] = useState(false);

  const openUnifiedSettings = () => {
    triggerHaptic(api.platform, api.ui, "selection");
    close();
    api.openSettings("general", "set.wtDisc.section");
  };

  const handleScan = async () => {
    if (scanning || settings.mode === "off") return;
    setScanning(true);
    try {
      const fresh = await forceScan();
      const count = fresh ? fresh.candidates.length : 0;
      api.overlays.toast(count > 0 ? t("wt.disc.scanDoneToast", { n: count }) : t("wt.disc.scanCleanToast"), {
        kind: "ok",
      });
    } finally {
      setScanning(false);
    }
  };

  const hasCandidates = settings.mode !== "off" && candidates.length > 0;
  const primaryBatchLabel =
    actions.selectedPaths.size > 0
      ? t("wt.disc.addSelected", { n: actions.activeTargets.length })
      : t("wt.disc.addAll", { n: candidates.length });

  return (
    <div className="wiz-form wt-disc-dlg" data-empty={!hasCandidates ? "true" : undefined}>
      <div className="wt-disc-dlg-bar">
        <div className="wt-disc-title-row">
          <span className="wt-disc-mode-pill" data-mode={settings.mode}>
            {modeLabel(t, settings.mode)}
          </span>
          {settings.mode !== "off" && settings.watchLive && (discovery?.watchingCount ?? 0) > 0 ? (
            <span className="wt-disc-live-pill">
              <span className="wt-disc-live-dot" aria-hidden="true" />
              <span>{t("wt.disc.watching")}</span>
            </span>
          ) : settings.mode !== "off" && !settings.watchLive ? (
            <span className="tag">{t("wt.disc.manualScanOnly")}</span>
          ) : null}
        </div>
        <div className="wt-disc-dlg-bar-acts">
          {settings.mode !== "off" ? (
            <button
              type="button"
              className="btn xs ghost"
              disabled={scanning || refreshing}
              onClick={() => void handleScan()}
            >
              {scanning ? <span className="spin" /> : <Icon name="reload" cls="xs" />}
              <span>{scanning ? t("wt.disc.scanning") : t("wt.disc.scanNow")}</span>
            </button>
          ) : null}
          <button
            type="button"
            className="ibtn wt-disc-dlg-mob-set"
            aria-label={t("wt.disc.settingsBtn")}
            onClick={openUnifiedSettings}
          >
            <Icon name="sliders" cls="sm" />
          </button>
        </div>
      </div>

      <div className="wt-disc-dlg-scroll">
        <DiscoveryCandidatesView
          discovery={discovery}
          settings={settings}
          operateBlocked={operateBlocked}
          actions={actions}
          showInlinePrimaryBatch={false}
          showEmpty
          emptyAction={openUnifiedSettings}
        />
      </div>

      <WizardFooter
        left={
          <button type="button" className="btn ghost wt-disc-dlg-foot-set" onClick={openUnifiedSettings}>
            <Icon name="sliders" cls="sm" />
            <span>{t("wt.disc.settingsBtn")}</span>
          </button>
        }
        onCancel={hasCandidates ? close : undefined}
        cancelLabel={t("common.close")}
        cancelDisabled={Boolean(actions.busyKey)}
        primaryLabel={hasCandidates ? primaryBatchLabel : t("common.close")}
        primaryType="button"
        primaryDisabled={hasCandidates ? Boolean(operateBlocked) || Boolean(actions.busyKey) : false}
        onPrimary={
          hasCandidates
            ? () => {
                void actions.adoptBatch(actions.activeTargets).then((ok) => {
                  if (ok && actions.activeTargets.length >= candidates.length) close();
                });
              }
            : close
        }
      />
    </div>
  );
}
