// Shared full-capability Workspace, All-Agent, and All-Model/Effort selectors for Spec wizards.
// Reuses Ramulus's first-class AgentPicker and ModelChip popovers with generous concentric geometry (DESIGN.md).
import type { HostStore } from "@ramulus/client";
import type { ExecutorInfo, Project, Workspace } from "@ramulus/core";
import { useContext, useEffect, useId, useMemo, useRef, useState } from "react";
import { useEnsureExecutorModels, useHostTree } from "../../host.tsx";
import type { T } from "../../i18n.tsx";
import { ExecLogo, Icon } from "../../icons.tsx";
import { formatWorkspacePath, isRemote } from "../../model/tree.ts";
import { openAuthWizard } from "../../settings/agents/AuthWizard.tsx";
import { ShellContext } from "../../shell/context.ts";
import { triggerHaptic } from "../../shell/environment.ts";
import { WorkspaceAvatar } from "../../ui/EntityAvatar.tsx";
import type { Overlays } from "../../ui/overlays.tsx";
import { WizardOptionCard, WizardOptionGroup, WizardSection } from "../../ui/Wizard.tsx";
import { openAgentPicker } from "../../workbench/AgentPicker.tsx";
import { ModelChip } from "../../workbench/ModelPicker.tsx";
import {
  defaultExecutor,
  defaultModel,
  executorGate,
  modelHasKnownEfforts,
  resolveModel,
} from "../../workbench/model/composer.ts";
import { useModelEffortOptions } from "../../workbench/use-model-effort-options.ts";

/** Returns non-archived project workspaces (excluding system home/companion) plus optional non-archived Home fallback. */
export function useKnowledgeWorkspaces(fallbackWorkspaces?: readonly Workspace[]) {
  const liveWorkspaces = useHostTree((s) => s.workspaces);
  const projects = useHostTree((s) => s.projects);
  const host = useHostTree((s) => s.host);
  const workspaces = liveWorkspaces.length > 0 ? liveWorkspaces : (fallbackWorkspaces ?? []);

  const projectWorkspaces = useMemo(
    () =>
      workspaces
        .filter((w) => !w.archived && !w.role)
        .sort((a, b) => Number(Boolean(b.primary)) - Number(Boolean(a.primary)) || a.name.localeCompare(b.name)),
    [workspaces],
  );
  const homeWorkspace = useMemo(
    () => workspaces.find((w) => !w.archived && w.role === "home" && !w.unavailable) ?? null,
    [workspaces],
  );
  const allEligible = useMemo(
    () => (projectWorkspaces.length > 0 ? projectWorkspaces : homeWorkspace ? [homeWorkspace] : []),
    [projectWorkspaces, homeWorkspace],
  );
  return { workspaces, projectWorkspaces, homeWorkspace, allEligible, projects, host };
}

/** Resolves all executors for a given workspace (multi-Host aware) with reactive Host tree updates. */
export function useWorkspaceExecutors(
  hostStore: HostStore,
  workspaceId: string | null | undefined,
  fallbackExecutors?: readonly ExecutorInfo[],
): readonly ExecutorInfo[] {
  const live = useHostTree((s) =>
    workspaceId && s.workspaces.some((w) => w.id === workspaceId)
      ? (hostStore.executorsForWorkspace?.(workspaceId) ?? s.executors)
      : s.executors,
  );
  return live.length > 0 ? live : (fallbackExecutors ?? []);
}

function WorkspaceSearchPopover({
  workspaces,
  projects,
  selectedId,
  hostStore,
  t,
  onSelect,
  onAddWorkspace,
  close,
}: {
  workspaces: readonly Workspace[];
  projects: readonly Project[];
  selectedId: string;
  hostStore: HostStore;
  t: T;
  onSelect: (ws: Workspace) => void;
  onAddWorkspace?: (() => void) | undefined;
  close: () => void;
}) {
  const [q, setQ] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  const host = useHostTree((s) => s.host);

  useEffect(() => {
    searchRef.current?.focus({ preventScroll: true });
  }, []);

  const projectMap = useMemo(() => new Map(projects.map((p) => [p.id, p.name])), [projects]);
  const needle = q.trim().toLowerCase();
  const filtered = useMemo(
    () =>
      workspaces.filter((w) => {
        if (!needle) return true;
        const proj = projectMap.get(w.projectId) ?? "";
        const srcName = hostStore.directory?.sourceForWorkspace(w.id)?.name ?? "";
        return `${w.name} ${proj} ${w.path} ${w.branch ?? ""} ${srcName}`.toLowerCase().includes(needle);
      }),
    [hostStore.directory, needle, projectMap, workspaces],
  );

  return (
    <div className="kn-ws-pop">
      <div className="input-wrap kn-ws-pop-search">
        <Icon name="search" cls="sm" />
        <input
          ref={searchRef}
          value={q}
          placeholder={t("knowledge.picker.searchWorkspace")}
          aria-label={t("knowledge.picker.searchWorkspace")}
          onChange={(e) => setQ(e.target.value)}
        />
        {q ? (
          <button type="button" className="ap-clear" aria-label={t("model.clearSearch")} onClick={() => setQ("")}>
            <Icon name="x" cls="xs" />
          </button>
        ) : null}
      </div>
      <div className="kn-ws-pop-list" role="listbox" aria-label={t("spec.wizard.workspaceField")}>
        {filtered.length === 0 ? (
          <div className="kn-ws-pop-empty">{t("knowledge.picker.noMatchingWorkspace")}</div>
        ) : (
          filtered.map((w) => {
            const checked = w.id === selectedId;
            const proj = projectMap.get(w.projectId);
            const src = hostStore.directory?.sourceForWorkspace(w.id);
            const remote = src ? !src.local : isRemote(w, host);
            const disabled = Boolean(w.unavailable);
            return (
              <button
                key={w.id}
                type="button"
                role="option"
                aria-selected={checked}
                disabled={disabled}
                className="kn-ws-pop-row"
                onClick={() => {
                  onSelect(w);
                  close();
                }}
              >
                <WorkspaceAvatar workspace={w} size="sm" />
                <span className="kn-ws-pop-t">
                  <span className="kn-ws-pop-top">
                    <b className="ell">{w.name}</b>
                    {w.branch ? <span className="kn-sb-badge">{w.branch}</span> : null}
                    {remote ? <span className="kn-sb-badge">{src?.name ?? w.hostId}</span> : null}
                  </span>
                  <small className="ell">
                    {w.unavailable
                      ? w.unavailable
                      : proj
                        ? `${proj} · ${formatWorkspacePath(w.path)}`
                        : formatWorkspacePath(w.path)}
                  </small>
                </span>
                {checked ? <Icon name="check" cls="sm ck" /> : null}
              </button>
            );
          })
        )}
      </div>
      {onAddWorkspace ? (
        <div className="kn-ws-pop-foot">
          <button
            type="button"
            className="ap-foot-btn"
            onClick={() => {
              close();
              onAddWorkspace();
            }}
          >
            <Icon name="plus" cls="xs" />
            <span className="grow ell">{t("create.addWorkspace")}</span>
            <Icon name="chev" cls="xs" />
          </button>
        </div>
      ) : null}
    </div>
  );
}

/**
 * Full-capability Workspace selector for Knowledge/Spec wizards:
 * - Never hides silently when no project workspaces exist (renders an actionable empty card + Add Workspace CTA
 *   and optional Home space fallback so users are never stuck on a disabled Next button).
 * - Shows compact visual cards when <= 4 workspaces, or a searchable full-list picker when > 4 (never truncates).
 */
export function KnowledgeWorkspaceField({
  label,
  workspaceId,
  onChange,
  hostStore,
  overlays,
  t,
  fallbackWorkspaces,
  allowHomeFallback = true,
}: {
  label: string;
  workspaceId: string;
  onChange: (workspaceId: string) => void;
  hostStore: HostStore;
  overlays: Overlays;
  t: T;
  fallbackWorkspaces?: readonly Workspace[] | undefined;
  allowHomeFallback?: boolean | undefined;
}) {
  const api = useContext(ShellContext);
  const { projectWorkspaces, homeWorkspace, projects, host } = useKnowledgeWorkspaces(fallbackWorkspaces);
  const selectable = useMemo(() => {
    if (projectWorkspaces.length > 0) return projectWorkspaces;
    if (allowHomeFallback && homeWorkspace && workspaceId === homeWorkspace.id) return [homeWorkspace];
    return projectWorkspaces;
  }, [allowHomeFallback, homeWorkspace, projectWorkspaces, workspaceId]);

  const selectedWs =
    selectable.find((w) => w.id === workspaceId) ??
    (allowHomeFallback && homeWorkspace && homeWorkspace.id === workspaceId ? homeWorkspace : undefined);

  const projectMap = useMemo(() => new Map(projects.map((p) => [p.id, p.name])), [projects]);

  const handleAddWorkspace = api?.actions.addWorkspace ? () => api.actions.addWorkspace() : undefined;

  if (projectWorkspaces.length === 0 && !selectedWs) {
    return (
      <WizardSection title={label}>
        <div className="kn-ws-empty">
          <span className="kn-ws-empty-ic" aria-hidden="true">
            <Icon name="folder" cls="sm" />
          </span>
          <div className="kn-ws-empty-copy">
            <b>{t("knowledge.picker.noWorkspaceTitle")}</b>
            <span>{t("knowledge.picker.noWorkspaceSub")}</span>
          </div>
          <div className="kn-ws-empty-acts">
            {handleAddWorkspace ? (
              <button type="button" className="btn primary sm" onClick={handleAddWorkspace}>
                <Icon name="plus" cls="xs" />
                <span>{t("create.addWorkspace")}</span>
              </button>
            ) : null}
            {allowHomeFallback && homeWorkspace ? (
              <button
                type="button"
                className="btn ghost sm"
                onClick={() => {
                  triggerHaptic(api?.platform, api?.ui, "selection");
                  onChange(homeWorkspace.id);
                }}
              >
                <Icon name="home" cls="xs" />
                <span>{t("knowledge.picker.useHomeWorkspace", { name: homeWorkspace.name })}</span>
              </button>
            ) : null}
          </div>
        </div>
      </WizardSection>
    );
  }

  // Inline cards when <= 4 workspaces; rich searchable picker button when > 4 so ALL workspaces are reachable.
  if (selectable.length <= 4) {
    return (
      <div className="field kn-wiz-field">
        <div className="kn-field-head">
          <span className="lbl">{label}</span>
          {handleAddWorkspace ? (
            <button type="button" className="kn-inline-link" onClick={handleAddWorkspace}>
              <Icon name="plus" cls="xs" />
              <span>{t("create.addWorkspace")}</span>
            </button>
          ) : null}
        </div>
        <WizardOptionGroup label={label}>
          {selectable.map((w) => {
            const proj = projectMap.get(w.projectId);
            const src = hostStore.directory?.sourceForWorkspace(w.id);
            const remote = src ? !src.local : isRemote(w, host);
            const pathText = formatWorkspacePath(w.path);
            return (
              <WizardOptionCard
                key={w.id}
                compact
                leading={<WorkspaceAvatar workspace={w} size="sm" />}
                title={w.name}
                badge={w.branch ?? (remote ? (src?.name ?? w.hostId) : undefined)}
                description={w.unavailable ? w.unavailable : proj ? `${proj} · ${pathText}` : pathText}
                disabled={Boolean(w.unavailable)}
                selected={workspaceId === w.id}
                onSelect={() => {
                  triggerHaptic(api?.platform, api?.ui, "selection");
                  onChange(w.id);
                }}
              />
            );
          })}
        </WizardOptionGroup>
      </div>
    );
  }

  const activeWs = selectedWs ?? selectable[0];
  if (!activeWs) return null;
  const activeProj = projectMap.get(activeWs.projectId);
  const activeSrc = hostStore.directory?.sourceForWorkspace(activeWs.id);
  const activeRemote = activeSrc ? !activeSrc.local : isRemote(activeWs, host);

  return (
    <div className="field kn-wiz-field">
      <div className="kn-field-head">
        <span className="lbl">{label}</span>
        <span className="kn-field-meta num">{selectable.length}</span>
      </div>
      <button
        type="button"
        className="kn-picker-btn"
        aria-haspopup="listbox"
        aria-label={label}
        onClick={(e) => {
          overlays.popover(
            e.currentTarget,
            (close) => (
              <WorkspaceSearchPopover
                workspaces={selectable}
                projects={projects}
                selectedId={activeWs.id}
                hostStore={hostStore}
                t={t}
                onSelect={(ws) => {
                  triggerHaptic(api?.platform, api?.ui, "selection");
                  onChange(ws.id);
                }}
                onAddWorkspace={handleAddWorkspace}
                close={close}
              />
            ),
            { side: "bottom", align: "start", cls: "kn-ws-pop-shell", focus: false },
          );
        }}
      >
        <WorkspaceAvatar workspace={activeWs} size="sm" />
        <span className="kn-picker-t">
          <span className="kn-picker-top">
            <b className="ell">{activeWs.name}</b>
            {activeWs.branch ? <span className="kn-sb-badge">{activeWs.branch}</span> : null}
            {activeRemote ? <span className="kn-sb-badge">{activeSrc?.name ?? activeWs.hostId}</span> : null}
          </span>
          <small className="ell">
            {activeProj ? `${activeProj} · ${formatWorkspacePath(activeWs.path)}` : formatWorkspacePath(activeWs.path)}
          </small>
        </span>
        <Icon name="down" cls="xs kn-picker-chev" />
      </button>
    </div>
  );
}

function executorStatusTone(status: ExecutorInfo["readiness"]["status"]): "ready" | "warn" | "muted" {
  if (status === "ready") return "ready";
  if (status === "partial" || status === "needs-login" || status === "probing") return "warn";
  return "muted";
}

function executorStatusText(status: ExecutorInfo["readiness"]["status"], t: T): string {
  switch (status) {
    case "ready":
      return t("set.agents.ready");
    case "partial":
      return t("agents.store.partial");
    case "needs-login":
      return t("set.agents.needsLogin");
    case "not-installed":
      return t("set.agents.notInstalled");
    case "probing":
      return t("agents.store.probing");
    default:
      return t("composer.exec.error");
  }
}

/**
 * Full All-Agent + All-Model + Reasoning-Effort section inside a `WizardSection`.
 * - Surfaces ALL registered executors on the target workspace's Host via `openAgentPicker` (searchable, grouped, with logos).
 * - Surfaces ALL models & effort tiers for the chosen Agent via `ModelChip` (`initialView="browse"`),
 *   including dynamic OpenCode model effort loading (`useModelEffortOptions`), plus optional custom model ID input
 *   for executors that do not expose a static model catalog.
 */
export function KnowledgeAgentModelSection({
  title,
  workspaceId,
  executors,
  executorId,
  modelId,
  effort,
  onChange,
  overlays,
  t,
}: {
  title: string;
  workspaceId: string;
  executors: readonly ExecutorInfo[];
  executorId: string | null;
  modelId: string | null;
  effort: string | null;
  onChange: (next: { executor: string | null; model: string | null; effort: string | null }) => void;
  overlays: Overlays;
  t: T;
}) {
  const api = useContext(ShellContext);
  const customModelInputId = useId();
  const [showCustomModel, setShowCustomModel] = useState(false);

  const selectedExec = useMemo(
    () => (executorId ? executors.find((e) => e.id === executorId) : undefined) ?? defaultExecutor(executors, null),
    [executorId, executors],
  );
  const readyCount = useMemo(
    () => executors.filter((e) => e.readiness.status === "ready" || e.readiness.status === "partial").length,
    [executors],
  );
  const gate = executorGate(selectedExec);
  useEnsureExecutorModels(true);
  const resolved = resolveModel(selectedExec, modelId, effort);
  const hasCatalog = Boolean(selectedExec && selectedExec.readiness.models.length > 0);
  const dynamicEfforts = Boolean(
    selectedExec?.capabilities.modelEffortOptions && !modelHasKnownEfforts(resolved.model),
  );
  // Pre-warm dynamic effort catalog only when the selected model isn't already pre-warmed.
  useModelEffortOptions(
    workspaceId,
    dynamicEfforts && workspaceId && selectedExec ? selectedExec.id : undefined,
    resolved.modelId,
  );

  // Sync default executor/model when executors load or change host.
  useEffect(() => {
    if (!selectedExec) return;
    if (executorId !== selectedExec.id) {
      const def = defaultModel(selectedExec);
      onChange({ executor: selectedExec.id, model: def.model, effort: def.effort });
    }
  }, [executorId, onChange, selectedExec]);

  const openExecPicker = (anchor: HTMLElement) => {
    openAgentPicker(
      overlays,
      anchor,
      {
        executors,
        exec: selectedExec ?? null,
        execId: selectedExec?.id ?? null,
        onPick: (picked) => {
          const def = defaultModel(picked);
          setShowCustomModel(false);
          onChange({ executor: picked.id, model: def.model, effort: def.effort });
        },
      },
      { side: "bottom", align: "start" },
    );
  };

  const openSettings = () => {
    if (!api) return;
    if (typeof api.openSettings === "function") api.openSettings("agents");
    else api.ui?.getState().set(() => ({ settings: "agents" }));
  };

  const statusTone = selectedExec ? executorStatusTone(selectedExec.readiness.status) : "muted";
  const statusText = selectedExec ? executorStatusText(selectedExec.readiness.status, t) : t("composer.exec.none");
  const modelCount = selectedExec?.readiness.modelCount ?? selectedExec?.readiness.models.length ?? 0;

  return (
    <WizardSection
      title={title}
      aside={
        executors.length > 0 ? (
          <span className="num">
            {t("knowledge.picker.agentsAvailable", { ready: readyCount, total: executors.length })}
          </span>
        ) : null
      }
    >
      {executors.length === 0 ? (
        <div className="kn-static-note">
          <Icon name="info" cls="xs" />
          <span>{t("plans.executor.empty")}</span>
        </div>
      ) : (
        <div className="kn-agent-grid">
          <div className="field kn-wiz-field">
            <div className="kn-field-head">
              <span className="lbl">{t("knowledge.picker.agentField")}</span>
              <span className="kn-field-meta num">
                {t("knowledge.picker.agentsAvailable", { ready: readyCount, total: executors.length })}
              </span>
            </div>
            <button
              type="button"
              className="kn-picker-btn"
              aria-haspopup="menu"
              aria-label={t("knowledge.picker.agentField")}
              onClick={(e) => openExecPicker(e.currentTarget)}
            >
              <span className="kn-exec-tile" aria-hidden="true">
                <ExecLogo executor={selectedExec?.id ?? ""} />
              </span>
              <span className="kn-picker-t">
                <span className="kn-picker-top">
                  <b className="ell">{selectedExec?.name ?? t("composer.exec.none")}</b>
                  <span className={`kn-status-pill is-${statusTone}`}>{statusText}</span>
                </span>
                <small className="ell">
                  {[
                    selectedExec?.readiness.version && selectedExec.readiness.version.toLowerCase() !== "builtin"
                      ? /^\d/.test(selectedExec.readiness.version)
                        ? `v${selectedExec.readiness.version}`
                        : selectedExec.readiness.version
                      : null,
                    selectedExec?.protocol,
                    modelCount > 0 ? t("agents.store.modelsCount", { n: modelCount }) : null,
                  ]
                    .filter(Boolean)
                    .join(" · ") || t("composer.exec.pick")}
                </small>
              </span>
              <Icon name="down" cls="xs kn-picker-chev" />
            </button>
          </div>

          {selectedExec ? (
            <div className="field kn-wiz-field">
              <div className="kn-field-head">
                <span className="lbl">{t("knowledge.picker.modelField")}</span>
                {hasCatalog ? (
                  <button type="button" className="kn-inline-link" onClick={() => setShowCustomModel((v) => !v)}>
                    <span>
                      {showCustomModel ? t("knowledge.picker.useCatalogModel") : t("knowledge.picker.customModel")}
                    </span>
                  </button>
                ) : null}
              </div>

              {hasCatalog && !showCustomModel ? (
                <ModelChip
                  exec={selectedExec}
                  workspaceId={workspaceId}
                  modelId={resolved.modelId}
                  effort={resolved.effort}
                  className="kn-model-trigger"
                  side="bottom"
                  align="start"
                  initialView="browse"
                  onPick={(c) => {
                    onChange({
                      executor: selectedExec.id,
                      model: c.model !== undefined ? c.model : resolved.modelId,
                      effort: c.effort !== undefined ? c.effort : resolved.effort,
                    });
                  }}
                />
              ) : (
                <input
                  id={customModelInputId}
                  className="input"
                  value={modelId ?? ""}
                  placeholder={t("knowledge.picker.customModelPlaceholder")}
                  aria-label={t("knowledge.picker.modelField")}
                  onChange={(e) => {
                    const val = e.currentTarget.value.trim();
                    onChange({ executor: selectedExec.id, model: val || null, effort: null });
                  }}
                />
              )}
            </div>
          ) : null}

          {selectedExec && !gate.enabled ? (
            <div className="kn-agent-warn" role="status">
              <Icon name="info" cls="xs" />
              <span className="grow">
                {selectedExec.readiness.message?.trim() ||
                  t("knowledge.picker.agentNotReadyHint", { name: selectedExec.name })}
              </span>
              {selectedExec.readiness.status === "needs-login" && api ? (
                <button
                  type="button"
                  className="btn ghost xs"
                  onClick={() => {
                    const hostKey = api.host.directory?.unscopeExecutorId?.(selectedExec.id).hostKey ?? "local";
                    openAuthWizard(api, { executor: selectedExec, hostKey });
                  }}
                >
                  {t("agents.store.pill.signIn")}
                </button>
              ) : api ? (
                <button type="button" className="btn ghost xs" onClick={openSettings}>
                  {t("composer.exec.manage")}
                </button>
              ) : null}
            </div>
          ) : null}
        </div>
      )}
    </WizardSection>
  );
}
