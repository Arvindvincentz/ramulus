// Top status summary, removable filter chips synced with query qualifiers, quick trait pills,
// sort menu pill, batch select toggle, and honest offline / short-query banners.
import {
  formatHistoryQuery,
  type HistoryHasFlag,
  type HistoryHostState,
  type HistorySortBy,
  parseHistoryQuery,
} from "@ramulus/core";
import { useMemo } from "react";
import { useHostTree } from "../../host.tsx";
import { useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import { useShell } from "../../shell/context.ts";
import { type MenuItem, useOverlays } from "../../ui/overlays.tsx";
import { openLocalSessionImportDialog } from "./QuickHistoryImport.tsx";
import {
  HISTORY_BUCKET_LABELS,
  HISTORY_FLAG_LABELS,
  HISTORY_SORT_LABELS,
  hasHistoryFilters,
  useHistoryUi,
} from "./store.ts";

interface ActiveChip {
  id: string;
  label: string;
  onRemove: () => void;
}

export function HistoryFilterBar({
  hasResults,
  totalCount,
  totalMatches,
  isSearchMode,
  searchHint,
  hostStates,
  onRetryHosts,
}: {
  hasResults: boolean;
  totalCount: number;
  totalMatches: number;
  isSearchMode: boolean;
  searchHint: string | null;
  hostStates: readonly HistoryHostState[];
  onRetryHosts: () => void;
}) {
  const api = useShell();
  const t = useT();
  const overlays = useOverlays();
  const projects = useHostTree((s) => s.projects);
  const workspaces = useHostTree((s) => s.workspaces);
  const executors = useHostTree((s) => s.executors);
  const hostSources = useHostTree((s) => s.hostSources);

  const submittedQuery = useHistoryUi((s) => s.submittedQuery);
  const bucket = useHistoryUi((s) => s.bucket);
  const projectId = useHistoryUi((s) => s.projectId);
  const workspaceId = useHistoryUi((s) => s.workspaceId);
  const executor = useHistoryUi((s) => s.executor);
  const hostId = useHistoryUi((s) => s.hostId);
  const lifecycle = useHistoryUi((s) => s.lifecycle);
  const flags = useHistoryUi((s) => s.flags);
  const sort = useHistoryUi((s) => s.sort);
  const includeAux = useHistoryUi((s) => s.includeAux);
  const selectMode = useHistoryUi((s) => s.selectMode);
  const facets = useHistoryUi((s) => s.facets);

  const setQuery = useHistoryUi((s) => s.setQuery);
  const commitQuery = useHistoryUi((s) => s.commitQuery);
  const setBucket = useHistoryUi((s) => s.setBucket);
  const setProjectId = useHistoryUi((s) => s.setProjectId);
  const setWorkspaceId = useHistoryUi((s) => s.setWorkspaceId);
  const setExecutor = useHistoryUi((s) => s.setExecutor);
  const setHostId = useHistoryUi((s) => s.setHostId);
  const setLifecycle = useHistoryUi((s) => s.setLifecycle);
  const toggleFlag = useHistoryUi((s) => s.toggleFlag);
  const setSort = useHistoryUi((s) => s.setSort);
  const setIncludeAux = useHistoryUi((s) => s.setIncludeAux);
  const setSelectMode = useHistoryUi((s) => s.setSelectMode);
  const clearFilters = useHistoryUi((s) => s.clearFilters);

  const parsedQuery = useMemo(() => parseHistoryQuery(submittedQuery), [submittedQuery]);

  // Scope headline in browse mode
  const scopeHeading = useMemo(() => {
    if (projectId) {
      return (
        projects.find((p) => p.id === projectId)?.name ??
        facets?.byProject.find((p) => p.id === projectId)?.label ??
        projectId
      );
    }
    if (workspaceId) {
      return (
        workspaces.find((w) => w.id === workspaceId)?.name ??
        facets?.byWorkspace.find((w) => w.id === workspaceId)?.label ??
        workspaceId
      );
    }
    if (executor) {
      return (
        executors.find((e) => e.id === executor)?.name ??
        facets?.byExecutor.find((e) => e.id === executor)?.label ??
        executor
      );
    }
    return t(HISTORY_BUCKET_LABELS[bucket]);
  }, [
    bucket,
    executor,
    executors,
    facets?.byExecutor,
    facets?.byProject,
    facets?.byWorkspace,
    projectId,
    projects,
    t,
    workspaceId,
    workspaces,
  ]);

  // Build active removable chips synced with both store filters and query qualifiers
  const activeChips = useMemo(() => {
    const chips: ActiveChip[] = [];

    if (bucket !== "all") {
      chips.push({ id: "bucket", label: t(HISTORY_BUCKET_LABELS[bucket]), onRemove: () => setBucket("all") });
    }
    if (projectId) {
      const label =
        projects.find((p) => p.id === projectId)?.name ??
        facets?.byProject.find((p) => p.id === projectId)?.label ??
        projectId;
      chips.push({ id: `proj:${projectId}`, label, onRemove: () => setProjectId(null) });
    }
    if (workspaceId) {
      const label =
        workspaces.find((w) => w.id === workspaceId)?.name ??
        facets?.byWorkspace.find((w) => w.id === workspaceId)?.label ??
        workspaceId;
      chips.push({ id: `ws:${workspaceId}`, label, onRemove: () => setWorkspaceId(null) });
    }
    if (executor) {
      const label =
        executors.find((e) => e.id === executor)?.name ??
        facets?.byExecutor.find((e) => e.id === executor)?.label ??
        executor;
      chips.push({ id: `exec:${executor}`, label, onRemove: () => setExecutor(null) });
    }
    if (hostId !== "all") {
      const matchedSrc = hostSources?.find((h) => h.key === hostId || h.host?.id === hostId);
      const label =
        matchedSrc?.name ??
        matchedSrc?.alias ??
        matchedSrc?.host?.name ??
        facets?.byHost.find((h) => h.id === hostId)?.label ??
        hostId;
      chips.push({ id: `host:${hostId}`, label, onRemove: () => setHostId("all") });
    }
    if (lifecycle === "active") {
      chips.push({ id: "lifecycle:active", label: t("history.lifecycle.active"), onRemove: () => setLifecycle("all") });
    }
    for (const fl of flags) {
      if (fl === "diff" || fl === "error") continue; // already shown as quick toggles
      chips.push({ id: `flag:${fl}`, label: t(HISTORY_FLAG_LABELS[fl]), onRemove: () => toggleFlag(fl) });
    }

    // Query-inline structured qualifiers (clickable × rewrites search query via formatHistoryQuery)
    const updateQueryFilters = (mutate: (f: typeof parsedQuery.filters) => Partial<typeof parsedQuery.filters>) => {
      const nextFilters = { ...parsedQuery.filters, ...mutate(parsedQuery.filters) };
      const next = formatHistoryQuery({
        terms: parsedQuery.terms,
        excludeTerms: parsedQuery.excludeTerms,
        filters: nextFilters,
      });
      setQuery(next);
      commitQuery(next, false);
    };

    for (const file of parsedQuery.filters.files) {
      chips.push({
        id: `q:file:${file}`,
        label: `file:${file}`,
        onRemove: () => updateQueryFilters((f) => ({ files: f.files.filter((x) => x !== file) })),
      });
    }
    for (const ex of parsedQuery.filters.executor) {
      chips.push({
        id: `q:exec:${ex}`,
        label: `exec:${ex}`,
        onRemove: () => updateQueryFilters((f) => ({ executor: f.executor.filter((x) => x !== ex) })),
      });
    }
    for (const fl of parsedQuery.filters.has) {
      chips.push({
        id: `q:has:${fl}`,
        label: `has:${fl}`,
        onRemove: () => updateQueryFilters((f) => ({ has: f.has.filter((x) => x !== fl) })),
      });
    }
    for (const br of parsedQuery.filters.branch) {
      chips.push({
        id: `q:branch:${br}`,
        label: `branch:${br}`,
        onRemove: () => updateQueryFilters((f) => ({ branch: f.branch.filter((x) => x !== br) })),
      });
    }
    if (parsedQuery.filters.lifecycle) {
      chips.push({
        id: `q:is:${parsedQuery.filters.lifecycle}`,
        label: `is:${parsedQuery.filters.lifecycle}`,
        onRemove: () => updateQueryFilters(() => ({ lifecycle: null })),
      });
    }
    for (const m of parsedQuery.filters.model) {
      chips.push({
        id: `q:model:${m}`,
        label: `model:${m}`,
        onRemove: () => updateQueryFilters((f) => ({ model: f.model.filter((x) => x !== m) })),
      });
    }
    for (const sp of parsedQuery.filters.inSpace) {
      chips.push({
        id: `q:in:${sp}`,
        label: `in:${sp}`,
        onRemove: () => updateQueryFilters((f) => ({ inSpace: f.inSpace.filter((x) => x !== sp) })),
      });
    }
    for (const exTerm of parsedQuery.excludeTerms) {
      chips.push({
        id: `q:not:${exTerm}`,
        label: `-${exTerm}`,
        onRemove: () => {
          const next = formatHistoryQuery({
            terms: parsedQuery.terms,
            excludeTerms: parsedQuery.excludeTerms.filter((x) => x !== exTerm),
            filters: parsedQuery.filters,
          });
          setQuery(next);
          commitQuery(next, false);
        },
      });
    }

    return chips;
  }, [
    bucket,
    commitQuery,
    executor,
    executors,
    facets?.byExecutor,
    facets?.byHost,
    facets?.byProject,
    facets?.byWorkspace,
    flags,
    hostId,
    hostSources,
    lifecycle,
    parsedQuery,
    projectId,
    projects,
    setBucket,
    setExecutor,
    setHostId,
    setLifecycle,
    setProjectId,
    setQuery,
    setWorkspaceId,
    t,
    toggleFlag,
    workspaceId,
    workspaces,
  ]);

  const hasAnyFilter = useHistoryUi(hasHistoryFilters);
  const showClear = hasResults && hasAnyFilter;
  const showQuickFilters =
    hasResults || isSearchMode || lifecycle === "archived" || flags.includes("diff") || flags.includes("error");

  const sortOptions: readonly HistorySortBy[] = isSearchMode
    ? ["relevance", "updated", "created", "turns", "cost"]
    : ["updated", "created", "turns", "cost"];

  const effectiveSort: HistorySortBy = !isSearchMode && sort === "relevance" ? "updated" : sort;

  const openSortMenu = (anchor: HTMLElement) => {
    const items: MenuItem[] = sortOptions.map((opt) => ({
      label: t(HISTORY_SORT_LABELS[opt]),
      checked: effectiveSort === opt,
      run: () => setSort(opt),
    }));
    overlays.menu(anchor, items, { align: "end" });
  };

  const offlineHosts = useMemo(() => hostStates.filter((hs) => hs.status !== "online"), [hostStates]);
  const quickToggleFlag = (flag: HistoryHasFlag) => toggleFlag(flag);

  const importTargetWorkspaceId = useMemo(() => {
    if (workspaceId) return workspaceId;
    if (projectId) {
      return workspaces.find((w) => w.projectId === projectId && !w.archived && !w.unavailable)?.id ?? null;
    }
    return null;
  }, [projectId, workspaceId, workspaces]);

  if (!hasResults && !hasAnyFilter && !selectMode && offlineHosts.length === 0) return null;

  return (
    <header className="hist-bar">
      <div className="hist-bar-top" hidden={!hasResults && !selectMode}>
        <div className="hist-summary">
          {isSearchMode ? (
            <h1 className="hist-summary-title">
              {t("history.searchSummary", {
                q: submittedQuery,
                sessions: totalCount,
                matches: totalMatches,
              })}
            </h1>
          ) : (
            <h1 className="hist-summary-title">
              <span>{scopeHeading}</span>
              <span className="hist-dot" aria-hidden="true">
                ·
              </span>
              <span className="hist-summary-count num">{t("history.countSummary", { count: totalCount })}</span>
            </h1>
          )}
        </div>

        <div className="hist-bar-acts">
          {api.host.client.listNativeSessions ? (
            <button
              type="button"
              className="pill hist-import-pill"
              aria-haspopup="dialog"
              onClick={() => openLocalSessionImportDialog(api, { initialWorkspaceId: importTargetWorkspaceId })}
            >
              <Icon name="importData" cls="xs" />
              <span>{t("history.importLocal.button")}</span>
            </button>
          ) : null}

          <button
            type="button"
            className="pill hist-sort-pill"
            aria-haspopup="menu"
            aria-label={`${t("history.sort.label")}: ${t(HISTORY_SORT_LABELS[effectiveSort])}`}
            onClick={(e) => openSortMenu(e.currentTarget)}
          >
            <Icon name="sort" cls="xs" />
            <span>{t(HISTORY_SORT_LABELS[effectiveSort])}</span>
            <Icon name="down" cls="xs" />
          </button>

          <button
            type="button"
            className={`pill hist-select-pill${selectMode ? " is-active" : ""}`}
            aria-pressed={selectMode}
            onClick={() => setSelectMode(!selectMode)}
          >
            <Icon name={selectMode ? "check" : "list"} cls="xs" />
            <span>{selectMode ? t("history.selectDone") : t("history.select")}</span>
          </button>
        </div>
      </div>

      <div className="hist-bar-filters" hidden={!hasResults && !hasAnyFilter}>
        <fieldset className="hist-quick-pills" hidden={!showQuickFilters} aria-label={t("dest.filter")}>
          <button
            type="button"
            className="pill hist-qpill"
            hidden={!hasResults && lifecycle !== "archived"}
            aria-pressed={lifecycle === "archived"}
            onClick={() => setLifecycle(lifecycle === "archived" ? "all" : "archived")}
          >
            <Icon name="archive" cls="xs" />
            <span>{t("history.lifecycle.archived")}</span>
          </button>
          <button
            type="button"
            className="pill hist-qpill"
            hidden={!hasResults && !flags.includes("diff")}
            aria-pressed={flags.includes("diff")}
            onClick={() => quickToggleFlag("diff")}
          >
            <Icon name="code" cls="xs" />
            <span>{t("history.flag.diff")}</span>
          </button>
          <button
            type="button"
            className="pill hist-qpill"
            hidden={!hasResults && !flags.includes("error")}
            aria-pressed={flags.includes("error")}
            onClick={() => quickToggleFlag("error")}
          >
            <Icon name="shield" cls="xs" />
            <span>{t("history.flag.error")}</span>
          </button>
          {isSearchMode ? (
            <button
              type="button"
              className="pill hist-qpill"
              aria-pressed={includeAux}
              onClick={() => setIncludeAux(!includeAux)}
            >
              <Icon name="wrench" cls="xs" />
              <span>{t("history.includeAux")}</span>
            </button>
          ) : null}
          {activeChips.length === 0 && showClear ? (
            <button type="button" className="link-btn hist-clear-all" onClick={() => clearFilters()}>
              {t("history.clearFilters")}
            </button>
          ) : null}
        </fieldset>

        {activeChips.length > 0 ? (
          <div className="hist-active-chips">
            {activeChips.map((chip) => (
              <span key={chip.id} className="hist-chip">
                <span className="ell">{chip.label}</span>
                <button
                  type="button"
                  className="hist-chip-x"
                  aria-label={`${t("common.close")} ${chip.label}`}
                  onClick={chip.onRemove}
                >
                  <Icon name="x" cls="xs" />
                </button>
              </span>
            ))}
            {showClear ? (
              <button type="button" className="link-btn hist-clear-all" onClick={() => clearFilters()}>
                {t("history.clearFilters")}
              </button>
            ) : null}
          </div>
        ) : null}
      </div>

      {offlineHosts.length > 0 ? (
        <div className="hist-banner is-warn" role="status">
          <div className="hist-banner-body">
            <Icon name="server" cls="sm" />
            <span>{t("history.offlineBanner", { names: offlineHosts.map((h) => h.hostName).join(", ") })}</span>
          </div>
          <button type="button" className="btn xs" onClick={onRetryHosts}>
            {t("common.retry")}
          </button>
        </div>
      ) : null}

      {isSearchMode && searchHint ? (
        <div className="hist-banner is-info" role="status">
          <div className="hist-banner-body">
            <Icon name="info" cls="sm" />
            <span>{searchHint}</span>
          </div>
        </div>
      ) : null}
    </header>
  );
}
