import {
  type CompanionSummary,
  type ExecutorInfo,
  executorCatalogNeedsRefresh,
  type ModelEffortOptions,
  type ModelOption,
  matchModelOption,
  rawExecutorKey,
  resolveCatalogEffort,
  type Workspace,
} from "@ramulus/core";
import { resolveCompanionFromList, toCompanionRef } from "../companion/companion-ref.ts";
import { buildHostLabels } from "../host/display-names.ts";
import type {
  DesktopQuickEntryCatalog,
  DesktopQuickEntryPayload,
  DesktopQuickEntryRequest,
  DesktopQuickEntryScope,
} from "../platform.ts";
import type { ShellApi } from "../shell/api.ts";
import {
  resolveInitialExecutor,
  resolveModelSwitchTier,
  resolvePreferredModelConfig,
} from "../state/composer-memory.ts";
import { currentWs } from "../workbench/actions.tsx";
import {
  executorChoices,
  modelHasKnownEfforts,
  modelSupportsFast,
  reasoningOptions,
  resolveModel,
} from "../workbench/model/composer.ts";
import { buildProjectSummaries } from "../workbench/model/draft-targets.ts";
import { effortCache, effortKey } from "../workbench/model/effort-resource.ts";
import {
  effortCompactLabel,
  effortStopLabel,
  effortTierLevel,
  resolveEffortTier,
} from "../workbench/model/effort-tier.ts";
import {
  describeExecutor,
  effortLabel,
  groupForExecutor,
  groupLabel,
  modelDisplayName,
  modelSubId,
} from "../workbench/model/picker-labels.ts";
import { readComposerMemory } from "./host-composer-memory.ts";
import { formatWorkspacePath, isRemote } from "./tree.ts";

function scopeFor(api: ShellApi, ws: Workspace): DesktopQuickEntryScope {
  const source = api.host.directory?.sourceForWorkspace(ws.id);
  const local = api.host.getState().host;
  const dataEpoch = (source?.host ?? (local?.id === ws.hostId ? local : null))?.dataEpoch;
  return { workspaceId: ws.id, projectId: ws.projectId, hostId: ws.hostId, ...(dataEpoch ? { dataEpoch } : {}) };
}

export function quickEntryWorkspace(api: ShellApi, scope: Partial<DesktopQuickEntryScope>) {
  const state = api.host.getState();
  const id = scope.workspaceId ?? currentWs(api);
  const ws = state.workspaces.find((w) => w.id === id);
  if (!ws || ws.archived || ws.unavailable || !state.projects.some((p) => p.id === ws.projectId)) return null;
  if (scope.projectId && ws.projectId !== scope.projectId) return null;
  if (scope.hostId && ws.hostId !== scope.hostId) return null;
  if (scope.dataEpoch && scopeFor(api, ws).dataEpoch !== scope.dataEpoch) return null;
  return ws.id;
}

function quickEntryProjects(api: ShellApi, workspaceId: string | null): DesktopQuickEntryCatalog["projects"] {
  const { projects, workspaces, host, hostSources, capacityByHost } = api.host.getState();
  const t = api.t;
  const hostLabels = buildHostLabels(hostSources, capacityByHost, t);
  const sourceForWorkspace = (id: string) => api.host.directory?.sourceForWorkspace(id);
  const summaries = buildProjectSummaries({
    hostLabels,
    projects,
    workspaces,
    host,
    sourceForWorkspace,
    currentWorkspaceId: workspaceId ?? "",
    query: "",
  });
  return summaries.map((row) => {
    const unavailable = t(row.activeCount ? "draft.target.allUnavailable" : "draft.target.noWorkspaces");
    return {
      id: row.project.id,
      label: row.displayName,
      detail: row.availableWorkspace
        ? [row.previewLine, ...row.remoteHostNames].filter(Boolean).join(" · ")
        : unavailable,
      badge: t("draft.target.wsCount", { count: row.activeCount }),
      defaultWorkspaceId: row.availableWorkspace?.id ?? null,
      ...(!row.availableWorkspace ? { disabledReason: unavailable } : {}),
      workspaces: row.workspaces.map(({ workspace: w, isWorktreeChild }) => {
        const source = sourceForWorkspace(w.id);
        const remote = source ? !source.local : isRemote(w, host);
        const hostName = remote || hostLabels.multiple ? hostLabels.name(source) || w.hostId : "";
        const badge = w.unavailable
          ? t("draft.target.unavailableTag")
          : w.worktree || isWorktreeChild
            ? t("ws.worktree")
            : w.primary && w.branch
              ? t("ws.primary")
              : null;
        return {
          scope: scopeFor(api, w),
          label: hostLabels.workspace(w),
          branch: w.branch,
          git: !!(w.git || w.branch || w.worktree),
          host: hostName,
          detail: [hostName, formatWorkspacePath(w.path)].filter(Boolean).join(" · "),
          ...(badge ? { badge } : {}),
          ...(w.unavailable ? { disabledReason: t("draft.target.unavailableTag") } : {}),
        };
      }),
    };
  });
}

export function quickEntryCompanions(api: ShellApi): CompanionSummary[] {
  const state = api.host.getState();
  return (state.allCompanions ?? state.companions ?? []).filter((p) => p.status !== "archived");
}

function available(api: ShellApi, workspaceId: string) {
  return executorChoices(api.host.executorsForWorkspace?.(workspaceId) ?? api.host.getState().executors);
}

// Dynamic tiers come from the same cache as ModelPicker. Never query an arbitrary model from IPC.
function nativeEfforts(api: ShellApi, workspaceId: string, exec: ExecutorInfo, model: ModelOption) {
  if (!exec.capabilities.modelEffortOptions || modelHasKnownEfforts(model)) return null;
  const host = api.host;
  const read = host.client.modelEffortOptions;
  const key = effortKey(host.getState(), workspaceId, exec.id, model.id);
  if (!key || !read) return null;
  return {
    peek: () => host.resources.peek<ModelEffortOptions>(key)?.data,
    load: () =>
      host.resources.read(key, (signal) => read(workspaceId, exec.id, model.id, signal), {
        ...effortCache,
        tags: ["executors", `effort:${workspaceId}`],
      }),
  };
}

/** Read locally on reveal. Only opening the model list can hydrate a deferred or expired catalog. */
export async function quickEntryCatalog(
  api: ShellApi,
  request: Extract<DesktopQuickEntryRequest, { kind: "catalog" }>,
): Promise<DesktopQuickEntryCatalog> {
  const workspaceId = quickEntryWorkspace(api, request);
  const choices = workspaceId ? available(api, workspaceId) : [];
  const prefs = readComposerMemory(api, workspaceId);
  const chosen =
    choices.find((c) => c.exec.id === request.executor && c.gate.enabled)?.exec ??
    resolveInitialExecutor({ prefs, workspaceId, executors: choices.filter((c) => c.gate.enabled).map((c) => c.exec) })
      .executor;
  let exec = chosen;
  if (request.hydrate && chosen?.capabilities.modelCatalog && workspaceId) {
    await Promise.all([
      chosen.readiness.modelsOmitted ? api.host.ensureExecutorModels?.(chosen.id) : undefined,
      executorCatalogNeedsRefresh(chosen, Date.now())
        ? api.host.refreshExecutorModels?.(chosen.id, undefined, "auto")
        : undefined,
    ]);
    exec = available(api, workspaceId).find((c) => c.exec.id === chosen.id && c.gate.enabled)?.exec;
  }
  const models = exec?.capabilities.modelCatalog ? exec.readiness.models : [];
  const preferred = resolvePreferredModelConfig({ prefs, exec, workspaceId });
  const selectedId = request.model === undefined ? preferred.model : request.model;
  const current = resolveModel(exec, selectedId, preferred.effort).model;
  const native = workspaceId && exec && current ? nativeEfforts(api, workspaceId, exec, current) : null;
  const loaded = request.hydrate && native ? await native.load() : native?.peek();
  const pinned = prefs.executorDefaults[rawExecutorKey(exec?.id) ?? ""]?.model;
  const pinnedId = pinned ? matchModelOption(pinned, models)?.id : null;
  const t = api.t;
  const companions = quickEntryCompanions(api);
  const state = api.host.getState();
  const multipleHosts = companions.some((p) => p.hostId !== companions[0]?.hostId);
  const preferredPet = resolveCompanionFromList(
    companions,
    api.ui.getState().selectedCompanionRef,
    state.primaryCompanionId,
  );
  const portraits =
    request.portraits && companions.length
      ? (await import("../companion/quick-entry-portraits.tsx")).quickEntryPortraits(companions)
      : [];
  const projects = quickEntryProjects(api, workspaceId);
  return {
    workspaceId,
    projects,
    picker: {
      project: t("draft.target.projectTitle"),
      workspace: t("draft.target.wsTitle"),
      projectSearch: t("draft.target.projectSearch"),
      workspaceSearch: t("draft.target.wsSearch"),
      projectCount: t("draft.target.projectCount", { count: projects.length }),
      unavailableWorkspace: t("right.unavailableTitle"),
      noWorkspaces: t("draft.target.noWorkspaces"),
      agent: t("composer.exec.selectTitle"),
      model: t("model.selectTitle"),
      companion: t("companion.switcher.label"),
      agentSearch: t("set.agents.search"),
      modelSearch: t("model.search"),
      companionSearch: t("companion.inbox.search"),
      clear: t("model.clearSearch"),
      ready: t("composer.exec.readyCount", { count: choices.filter((c) => c.gate.enabled).length }),
      count: t("model.count", { count: exec?.readiness.modelCount ?? models.length }),
      groups: { ready: groupLabel(t, "ready"), setup: groupLabel(t, "setup"), more: groupLabel(t, "more") },
      switch: t("model.switch"),
      defaultAt: t("model.defaultAt"),
      native: t("model.useAgentDefault"),
      effort: t("model.effort"),
      reset: t("model.resetShort"),
      fastOn: t("model.fastOn"),
      fastOff: t("model.fastOff"),
    },
    executors: choices.map(({ exec, gate }) => ({
      id: exec.id,
      label: exec.name,
      group: groupForExecutor(exec, gate),
      detail: describeExecutor(t, exec, gate, false),
      partial: exec.readiness.status === "partial",
      ...(prefs.defaultExecutor && prefs.defaultExecutor === rawExecutorKey(exec.id)
        ? { badge: t("composer.exec.defaultTag") }
        : {}),
      ...(!gate.enabled ? { disabledReason: t(gate.reason ?? "composer.exec.error") } : {}),
    })),
    executor: exec?.id ?? null,
    models: models.map((option) => {
      const active = !!current && current.id === option.id;
      const m = reasoningOptions(active ? { ...option, ...current, ...loaded } : option);
      const label = modelDisplayName(m, m.id, t("model.none"));
      const badge = pinnedId === m.id ? t("model.pinnedBadge") : m.isDefault ? t("model.defaultBadge") : null;
      const tier =
        active && exec && selectedId && selectedId !== preferred.model
          ? resolveModelSwitchTier({
              prefs,
              workspaceId,
              exec,
              nextModel: m,
              currentModelId: preferred.model,
              currentEffort: preferred.effort,
              currentFast: preferred.fast,
            })
          : selectedId === preferred.model
            ? preferred
            : { effort: null, fast: false };
      const dynamic = exec?.capabilities.modelEffortOptions && !modelHasKnownEfforts(m) && !(active && loaded);
      return {
        id: m.id,
        label,
        detail: modelSubId(m, label),
        ...(badge ? { badge } : {}),
        ...(m.isDefault ? { isDefault: true } : {}),
        ...(dynamic ? { dynamic: true } : {}),
        ...(modelSupportsFast(exec, m) ? { supportsFast: true, fast: active && tier.fast } : {}),
        ...(m.efforts.length
          ? {
              efforts: m.efforts.map((id, i) => {
                const tier = resolveEffortTier(id, i, m.efforts.length);
                const name = effortLabel(t, id);
                return {
                  id,
                  label: name,
                  compact: effortCompactLabel(name, id),
                  stop: effortStopLabel(name, id, m.efforts.length),
                  tier,
                  level: effortTierLevel(tier),
                };
              }),
              defaultEffort: resolveCatalogEffort(m, null),
              effort: resolveCatalogEffort(m, active ? tier.effort : null),
            }
          : {}),
      };
    }),
    model: preferred.model,
    defaultModel: models.find((option) => option.isDefault)?.label ?? null,
    companions: companions.map((p, index) => {
      const host = state.hostSources?.find((s) => s.host?.id === p.hostId);
      const portrait = portraits[index];
      return {
        ref: toCompanionRef(p),
        label: p.name,
        host: multipleHosts ? (host?.alias ?? host?.name ?? host?.host?.name ?? p.hostId) : "",
        ...(p.isPrimary ? { badge: t("companion.switcher.primaryBadge") } : {}),
        ...(portrait ? { portrait } : {}),
      };
    }),
    companionId: preferredPet?.companionId ?? null,
  };
}

/** Recheck exact identifiers at handoff. A replaced Host or removed model must not redirect a draft. */
export function quickEntryConfig(api: ShellApi, workspaceId: string, payload: DesktopQuickEntryPayload) {
  if (!payload.executor) return payload.model === undefined ? {} : null;
  const exec = available(api, workspaceId).find((c) => c.exec.id === payload.executor && c.gate.enabled)?.exec;
  if (!exec) return null;
  const prefs = readComposerMemory(api, workspaceId);
  const preferred = resolvePreferredModelConfig({ prefs, exec, workspaceId });
  const model = payload.model === undefined ? preferred.model : payload.model;
  const nextModel = exec.capabilities.modelCatalog && exec.readiness.models.find((option) => option.id === model);
  if (model && !nextModel && !(exec.readiness.modelsOmitted && model === preferred.model)) return null;
  const choice = resolveModel(exec, model, preferred.effort).model;
  const native = choice && nativeEfforts(api, workspaceId, exec, choice);
  const offered = choice && reasoningOptions({ ...choice, ...native?.peek() });
  if (payload.effort !== undefined && !offered?.efforts.includes(payload.effort)) return null;
  if (payload.fast !== undefined && (!offered || !modelSupportsFast(exec, offered))) return null;
  const tier =
    nextModel && offered
      ? resolveModelSwitchTier({
          prefs,
          workspaceId,
          exec,
          nextModel: offered,
          currentModelId: preferred.model,
          currentEffort: preferred.effort,
          currentFast: preferred.fast,
        })
      : model === preferred.model
        ? preferred
        : { effort: null, fast: false };
  return {
    executor: exec.id,
    model,
    effort: payload.effort ?? tier.effort,
    fast: payload.fast ?? tier.fast,
    executorTouched: true,
    modelTouched: payload.model !== undefined,
  };
}
