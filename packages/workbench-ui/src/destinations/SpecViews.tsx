// Minimal Spec destination built directly on top of Ramulus's unified FileView + SelectionHandoffBar.
// 1 table (`specs`), 2 states (`active` / `archived`), 4-rule static validation, and independent Reviewer Verify.
import "./spec/spec.css";
import type { Spec, SpecFilesResponse, SpecValidationReport } from "@ramulus/core";
import { useCallback, useEffect, useMemo, useState } from "react";
import { runCommand, useEnsureDeferredSnapshot, useHostStore, useHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { ExecLogo, FileIcon, Icon } from "../icons.tsx";
import { useHostResource } from "../model/use-host-resource.ts";
import { useFormTier, useShell } from "../shell/context.ts";
import { SidebarEmptyCard } from "../shell/SidebarPrimitives.tsx";
import { SidebarFilter, TreeRow } from "../shell/TreeRow.tsx";
import { useUi } from "../state/ui-store.ts";
import { EmptyState } from "../ui/EmptyState.tsx";
import { formDialog } from "../ui/form-dialog.tsx";
import { type MenuItem, useOverlays } from "../ui/overlays.tsx";
import { FileView } from "../workbench/FileView.tsx";
import { agentKey } from "../workbench/keys.ts";
import { RightEmpty, Section } from "./common.tsx";
import { openNewSpecWizard, openSpecDispatchWizard } from "./spec/SpecWizards.tsx";
import { type SpecScopeFilter, useSpecUi } from "./spec/store.ts";

const EMPTY_SPECS: readonly Spec[] = [];

function specDotClass(spec: Spec): string {
  if (spec.status === "archived") return "sp-sb-dot is-archived";
  if (spec.lastVerify?.outcome === "passed") return "sp-sb-dot is-verified";
  if (spec.lastVerify?.outcome === "issues_found") return "sp-sb-dot is-warn";
  return "sp-sb-dot";
}

function useActiveSpec(): Spec | null {
  const specs = useHostTree((s) => s.specs ?? EMPTY_SPECS);
  const specId = useSpecUi((s) => s.specId);
  return useMemo(() => specs.find((s) => s.id === specId) ?? null, [specId, specs]);
}

export function SpecTop() {
  useEnsureDeferredSnapshot();
  const t = useT();
  const hostStore = useHostStore();
  const overlays = useOverlays();
  const workspaces = useHostTree((s) => s.workspaces);
  const activeWs = useUi((s) => s.ws);
  const specs = useHostTree((s) => s.specs ?? EMPTY_SPECS);
  const { scopeFilter, statusFilter, query, setScopeFilter, setStatusFilter, setQuery, selectSpec } = useSpecUi();

  const hasProject = specs.some((s) => s.scope === "project");
  const hasGlobal = specs.some((s) => s.scope === "global");
  const hasBothScopes = hasProject && hasGlobal;

  if (specs.length === 0) return null;

  const openScopeMenu = (anchor: HTMLElement) => {
    const scopes: Array<{ id: SpecScopeFilter; label: string; icon?: "globe" | "folder" }> = [
      { id: "all", label: t("spec.scope.all") },
      { id: "project", label: t("spec.scope.project"), icon: "folder" },
      { id: "global", label: t("spec.scope.global"), icon: "globe" },
    ];
    const items: MenuItem[] = scopes.map((sc) => ({
      label: sc.label,
      ...(sc.icon ? { icon: sc.icon } : {}),
      checked: scopeFilter === sc.id,
      run: () => setScopeFilter(sc.id),
    }));
    overlays.menu(anchor, items);
  };

  return (
    <div className="sp-sb-top">
      <div className="sp-sb-search-row">
        <SidebarFilter label={t("spec.filter")} value={query} onChange={setQuery} />
        {hasBothScopes ? (
          <button
            type="button"
            className={`ibtn sp-sb-scope-btn${scopeFilter !== "all" ? " is-filtered" : ""}`}
            aria-label={t("spec.scope.all")}
            aria-haspopup="menu"
            data-tip={t(`spec.scope.${scopeFilter}`)}
            onClick={(e) => openScopeMenu(e.currentTarget)}
          >
            <Icon
              name={scopeFilter === "global" ? "globe" : scopeFilter === "project" ? "folder" : "sliders"}
              cls="sm"
            />
          </button>
        ) : null}
      </div>

      <fieldset className="seg sp-sb-status-seg" aria-label={t("rail.spec")}>
        <button type="button" aria-pressed={statusFilter === "active"} onClick={() => setStatusFilter("active")}>
          {t("spec.status.active")}
        </button>
        <button type="button" aria-pressed={statusFilter === "archived"} onClick={() => setStatusFilter("archived")}>
          {t("spec.status.archived")}
        </button>
      </fieldset>

      <button
        type="button"
        className="sp-sb-create"
        onClick={() =>
          openNewSpecWizard({
            defaultWorkspaceId: activeWs,
            workspaces,
            hostStore,
            overlays,
            t,
            onCreated: (id, primary) => {
              setStatusFilter("active");
              selectSpec(id, primary ?? null);
            },
          })
        }
      >
        <Icon name="folderPlus" cls="sm" />
        <span>{t("spec.newSpec")}</span>
      </button>
    </div>
  );
}

export function SpecBody() {
  useEnsureDeferredSnapshot();
  const api = useShell();
  const t = useT();
  const hostStore = useHostStore();
  const overlays = useOverlays();
  const specs = useHostTree((s) => s.specs ?? EMPTY_SPECS);
  const workspaces = useHostTree((s) => s.workspaces);
  const executors = useHostTree((s) => s.executors);
  const activeWs = useUi((s) => s.ws);
  const { specId, scopeFilter, statusFilter, query, selectSpec, setStatusFilter } = useSpecUi();

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return specs.filter((s) => {
      if (s.status !== statusFilter) return false;
      if (scopeFilter !== "all" && s.scope !== scopeFilter) return false;
      if (!q) return true;
      return s.title.toLowerCase().includes(q) || s.slug.toLowerCase().includes(q);
    });
  }, [query, scopeFilter, specs, statusFilter]);

  const projectSpecs = useMemo(() => filtered.filter((s) => s.scope === "project"), [filtered]);
  const globalSpecs = useMemo(() => filtered.filter((s) => s.scope === "global"), [filtered]);

  // Auto-select the newest visible Spec only when nothing is selected yet (avoid clobbering a freshly created ID before SSE arrives).
  useEffect(() => {
    if (specId) return;
    const first = filtered[0] ?? specs[0];
    if (first) selectSpec(first.id);
  }, [filtered, selectSpec, specId, specs]);

  if (specs.length === 0) {
    return (
      <SidebarEmptyCard
        art="spec"
        title={t("spec.none")}
        hint={t("spec.noneHint")}
        action={{
          label: t("spec.newSpec"),
          primary: true,
          onClick: () =>
            openNewSpecWizard({
              defaultWorkspaceId: activeWs,
              workspaces,
              hostStore,
              overlays,
              t,
              onCreated: (id, primary) => {
                setStatusFilter("active");
                selectSpec(id, primary ?? null);
              },
            }),
        }}
      />
    );
  }

  const openAgent = (agentId: string) => {
    api.go("workbench");
    api.openTab(agentKey(agentId), { dest: "workbench" });
  };

  const confirmDelete = async (spec: Spec) => {
    const ok = await overlays.confirm({
      title: t("spec.delete"),
      body: t("spec.deleteConfirm", { title: spec.title }),
      ok: t("common.delete"),
      danger: true,
    });
    if (!ok) return;
    const res = await runCommand(hostStore, "spec.delete", {
      specId: spec.id,
      deleteFiles: spec.storageKind === "managed",
    });
    if (res.error) overlays.toast(res.error, { kind: "err" });
    else if (specId === spec.id) selectSpec(null);
  };

  const toggleArchive = async (spec: Spec) => {
    const nextStatus = spec.status === "archived" ? "active" : "archived";
    const res = await runCommand(hostStore, "spec.update", { specId: spec.id, status: nextStatus });
    if (res.error) overlays.toast(res.error, { kind: "err" });
    else overlays.toast(t(nextStatus === "archived" ? "spec.status.archived" : "spec.status.active"), { kind: "ok" });
  };

  const renderRow = (spec: Spec) => {
    const meta = spec.taskTotal > 0 ? `${spec.taskDone}/${spec.taskTotal}` : undefined;
    const menu: MenuItem[] = [
      ...(spec.status === "active"
        ? [
            {
              label: t("spec.verifyWithReviewer"),
              icon: "check" as const,
              run: () =>
                openSpecDispatchWizard({
                  spec,
                  mode: "verify",
                  executors,
                  hostStore,
                  overlays,
                  t,
                  onOpenAgent: openAgent,
                }),
            },
          ]
        : []),
      {
        label: spec.status === "archived" ? t("spec.reopen") : t("spec.archive"),
        icon: "archive",
        run: () => void toggleArchive(spec),
      },
      { sep: true },
      {
        label: t("spec.delete"),
        icon: "trash",
        danger: true,
        run: () => void confirmDelete(spec),
      },
    ];
    return (
      <TreeRow
        key={spec.id}
        d={0}
        leaf
        current={specId === spec.id}
        id={<span className={specDotClass(spec)} aria-hidden="true" />}
        title={spec.title}
        meta={meta}
        onOpen={() => selectSpec(spec.id)}
        onContextMenu={(e) => {
          e.preventDefault();
          overlays.menu(e.currentTarget, menu);
        }}
        hov={
          <button
            type="button"
            className="ibtn xs"
            aria-label={t("common.more")}
            aria-haspopup="menu"
            onClick={(e) => {
              e.stopPropagation();
              overlays.menu(e.currentTarget, menu);
            }}
          >
            <Icon name="more" cls="xs" />
          </button>
        }
      />
    );
  };

  if (filtered.length === 0) {
    return (
      <div className="sp-inspector">
        <div className="sp-muted">{t("spec.emptyTitle")}</div>
      </div>
    );
  }

  return (
    <>
      {projectSpecs.length > 0 ? (
        <Section title={t("spec.scope.project")} n={projectSpecs.length}>
          {projectSpecs.map(renderRow)}
        </Section>
      ) : null}
      {globalSpecs.length > 0 ? (
        <Section title={t("spec.scope.global")} n={globalSpecs.length}>
          {globalSpecs.map(renderRow)}
        </Section>
      ) : null}
    </>
  );
}

export function SpecStage() {
  useEnsureDeferredSnapshot();
  const api = useShell();
  const tier = useFormTier();
  const t = useT();
  const hostStore = useHostStore();
  const overlays = useOverlays();
  const specs = useHostTree((s) => s.specs ?? EMPTY_SPECS);
  const workspaces = useHostTree((s) => s.workspaces);
  const executors = useHostTree((s) => s.executors);
  const activeWs = useUi((s) => s.ws);
  const activeSpec = useActiveSpec();
  const { fileRelPath, workingCopyWorkspaceId, selectFile, setWorkingCopy, selectSpec, setStatusFilter } = useSpecUi();
  const [refreshTick, setRefreshTick] = useState(0);

  const filesRes = useHostResource<SpecFilesResponse>(
    hostStore,
    activeSpec ? `spec:files:${activeSpec.id}:${workingCopyWorkspaceId ?? ""}:${refreshTick}` : null,
    async (signal) => {
      if (!activeSpec || !hostStore.client.specs) throw new Error("Spec unavailable");
      return hostStore.client.specs.files(activeSpec.id, { workingCopyWorkspaceId, signal });
    },
    {
      tags: activeSpec ? [`spec:${activeSpec.id}`, "spec:"] : [],
      staleTimeMs: 15_000,
    },
  );

  const files = filesRes.data?.files ?? [];
  const activeFile = useMemo(() => {
    if (files.length === 0) return null;
    if (fileRelPath && files.some((f) => f.relPath === fileRelPath)) return fileRelPath;
    return files[0]?.relPath ?? null;
  }, [fileRelPath, files]);

  useEffect(() => {
    if (activeFile && activeFile !== fileRelPath) {
      selectFile(activeFile);
    }
  }, [activeFile, fileRelPath, selectFile]);

  const handleRefreshFiles = useCallback(() => {
    setRefreshTick((n) => n + 1);
  }, []);

  if (!activeSpec) {
    const empty = specs.length === 0;
    return (
      <div className="stage-empty">
        <EmptyState
          surface="stage"
          scene="spec"
          title={empty ? t("spec.none") : t("spec.emptyTitle")}
          body={empty ? t("spec.noneHint") : t("spec.emptyBody")}
          actions={
            <button
              type="button"
              className="btn primary"
              onClick={() =>
                openNewSpecWizard({
                  defaultWorkspaceId: activeWs,
                  workspaces,
                  hostStore,
                  overlays,
                  t,
                  onCreated: (id, primary) => {
                    setStatusFilter("active");
                    selectSpec(id, primary ?? null);
                  },
                })
              }
            >
              <Icon name="plus" cls="sm" />
              <span>{t("spec.newSpec")}</span>
            </button>
          }
        />
      </div>
    );
  }

  const openChecksInspector = () => {
    api.setRtab("checks");
    api.setRight(true);
  };

  const openAgent = (agentId: string) => {
    api.go("workbench");
    api.openTab(agentKey(agentId), { dest: "workbench" });
  };

  const toggleArchive = async () => {
    const nextStatus = activeSpec.status === "archived" ? "active" : "archived";
    const res = await runCommand(hostStore, "spec.update", { specId: activeSpec.id, status: nextStatus });
    if (res.error) overlays.toast(res.error, { kind: "err" });
    else overlays.toast(t(nextStatus === "archived" ? "spec.status.archived" : "spec.status.active"), { kind: "ok" });
  };

  const handleAddFile = () => {
    if (!filesRes.data || filesRes.data.singleFile) return;
    const { fileWorkspaceId, basePath } = filesRes.data;
    formDialog(overlays, {
      title: t("spec.addFile"),
      fields: [
        {
          id: "name",
          label: t("spec.addFile"),
          placeholder: t("spec.addFilePlaceholder"),
        },
      ],
      ok: t("spec.addFile"),
      submit: async (vals) => {
        let name = (vals.name ?? "").trim().replace(/^\/+/, "");
        if (!name) return { field: "name", message: t("spec.addFilePlaceholder") };
        if (!/\.(md|markdown|mdx)$/i.test(name)) name = `${name}.md`;
        const fullRel = basePath ? `${basePath}/${name}` : name;
        const heading = name.replace(/\.(md|markdown|mdx)$/i, "").replace(/[-_]+/g, " ");
        await hostStore.client.createFile(fileWorkspaceId, fullRel, "file", { text: `# ${heading}\n\n` });
        selectFile(name);
        handleRefreshFiles();
        return null;
      },
    });
  };

  const handleDelete = async () => {
    const ok = await overlays.confirm({
      title: t("spec.delete"),
      body: t("spec.deleteConfirm", { title: activeSpec.title }),
      ok: t("common.delete"),
      danger: true,
    });
    if (!ok) return;
    const res = await runCommand(hostStore, "spec.delete", {
      specId: activeSpec.id,
      deleteFiles: activeSpec.storageKind === "managed",
    });
    if (res.error) overlays.toast(res.error, { kind: "err" });
    else selectSpec(null);
  };

  const workingCopies = filesRes.data?.workingCopies ?? [];
  const moreMenuItems: MenuItem[] = [
    ...(activeSpec.status === "active"
      ? [
          ...(tier === "mobile"
            ? [
                {
                  label: t("spec.verifyWithReviewer"),
                  icon: "check" as const,
                  run: () =>
                    openSpecDispatchWizard({
                      spec: activeSpec,
                      mode: "verify",
                      executors,
                      hostStore,
                      overlays,
                      t,
                      onOpenAgent: openAgent,
                    }),
                },
              ]
            : []),
          {
            label: t("spec.reviseWithAgent"),
            icon: "edit" as const,
            run: () =>
              openSpecDispatchWizard({
                spec: activeSpec,
                mode: "revise",
                executors,
                hostStore,
                overlays,
                t,
                onOpenAgent: openAgent,
              }),
          },
        ]
      : []),
    {
      label: t("spec.tab.checks"),
      icon: "checks",
      run: openChecksInspector,
    },
    ...(workingCopies.length > 1
      ? [
          { sep: true as const },
          { group: t("spec.workingCopy") },
          ...workingCopies.map((wc) => ({
            label: wc.branch ? `${wc.name} (${wc.branch})` : wc.name,
            icon: "branch" as const,
            checked: (workingCopyWorkspaceId ?? workingCopies[0]?.workspaceId) === wc.workspaceId,
            run: () => setWorkingCopy(wc.workspaceId),
          })),
        ]
      : []),
    { sep: true },
    {
      label: activeSpec.status === "archived" ? t("spec.reopen") : t("spec.archive"),
      icon: "archive",
      run: () => void toggleArchive(),
    },
    {
      label: t("spec.delete"),
      icon: "trash",
      danger: true,
      run: () => void handleDelete(),
    },
  ];

  const fileWorkspaceId = filesRes.data?.fileWorkspaceId ?? null;
  const basePath = filesRes.data?.basePath ?? "";
  const effectiveFilePath = activeFile ? (basePath ? `${basePath}/${activeFile}` : activeFile) : null;

  const fileTabs = (
    <div className="sp-file-tabs" role="tablist" aria-label={t("spec.tab.files")}>
      {files.map((f) => (
        <button
          key={f.relPath}
          type="button"
          role="tab"
          aria-selected={activeFile === f.relPath}
          className={`sp-file-chip${activeFile === f.relPath ? " is-active" : ""}`}
          onClick={() => selectFile(f.relPath)}
        >
          <span className="fmark" aria-hidden="true">
            <FileIcon name={f.relPath} />
          </span>
          <span>{f.relPath}</span>
        </button>
      ))}
      {filesRes.data && !filesRes.data.singleFile ? (
        <button
          type="button"
          className="sp-file-chip sp-file-add"
          aria-label={t("spec.addFile")}
          data-tip={t("spec.addFile")}
          onClick={handleAddFile}
        >
          <Icon name="plus" cls="xs" />
        </button>
      ) : null}
    </div>
  );

  return (
    <div className="sp-stage">
      <header className="sp-header">
        <div className="sp-header-lead">
          <h1 className="sp-title">{activeSpec.title}</h1>
          <button
            type="button"
            className="sp-pill sp-header-meta"
            data-tip={activeSpec.status === "archived" ? t("spec.reopen") : t("spec.archive")}
            onClick={() => void toggleArchive()}
          >
            {t(activeSpec.status === "archived" ? "spec.status.archived" : "spec.status.active")}
          </button>
          {activeSpec.taskTotal > 0 ? (
            <span className="sp-pill sp-header-meta num">
              {activeSpec.taskDone}/{activeSpec.taskTotal}
            </span>
          ) : null}
          {activeSpec.lastVerify ? (
            <button
              type="button"
              className={`sp-pill sp-header-meta ${activeSpec.lastVerify.outcome === "passed" ? "is-ok" : "is-warn"}`}
              data-tip={activeSpec.lastVerify.summary}
              onClick={openChecksInspector}
            >
              <Icon name={activeSpec.lastVerify.outcome === "passed" ? "check" : "info"} cls="xs" />
              <span>{t(activeSpec.lastVerify.outcome === "passed" ? "spec.verify.passed" : "spec.verify.issues")}</span>
            </button>
          ) : null}
        </div>

        <div className="sp-header-acts">
          {activeSpec.status === "active" ? (
            <>
              {tier !== "mobile" ? (
                <button
                  type="button"
                  className="btn sm"
                  onClick={() =>
                    openSpecDispatchWizard({
                      spec: activeSpec,
                      mode: "verify",
                      executors,
                      hostStore,
                      overlays,
                      t,
                      onOpenAgent: openAgent,
                    })
                  }
                >
                  <Icon name="check" cls="sm" />
                  <span>{t("spec.verify")}</span>
                </button>
              ) : null}
              <button
                type="button"
                className="btn sm primary"
                onClick={() =>
                  openSpecDispatchWizard({
                    spec: activeSpec,
                    mode: "implement",
                    executors,
                    hostStore,
                    overlays,
                    t,
                    onOpenAgent: openAgent,
                  })
                }
              >
                <Icon name="play" cls="sm" />
                <span>{t("spec.implement")}</span>
              </button>
            </>
          ) : (
            <button type="button" className="btn sm" onClick={() => void toggleArchive()}>
              {t("spec.reopen")}
            </button>
          )}
          <button
            type="button"
            className="ibtn"
            aria-label={t("common.more")}
            aria-haspopup="menu"
            onClick={(e) => overlays.menu(e.currentTarget, moreMenuItems)}
          >
            <Icon name="more" cls="sm" />
          </button>
        </div>
      </header>

      <div className="sp-file-host">
        {fileWorkspaceId && effectiveFilePath ? (
          <FileView
            ws={fileWorkspaceId}
            path={effectiveFilePath}
            embedded={{
              hidePath: true,
              headerLeading: fileTabs,
              onSaved: handleRefreshFiles,
            }}
          />
        ) : filesRes.error ? (
          <div className="stage-empty">
            <EmptyState
              surface="stage"
              scene="spec-files"
              title={t("spec.emptyTitle")}
              body={filesRes.error}
              actions={
                <button type="button" className="btn" onClick={handleRefreshFiles}>
                  {t("common.retry")}
                </button>
              }
            />
          </div>
        ) : null}
      </div>
    </div>
  );
}

export function SpecRight({ tab, visible }: { tab: string; visible: boolean }) {
  const api = useShell();
  const t = useT();
  const hostStore = useHostStore();
  const overlays = useOverlays();
  const activeSpec = useActiveSpec();
  const agents = useHostTree((s) => s.agents);
  const executors = useHostTree((s) => s.executors);
  const { selectFile } = useSpecUi();
  const [valTick, setValTick] = useState(0);

  const validation = useHostResource<SpecValidationReport>(
    hostStore,
    visible && tab === "checks" && activeSpec ? `spec:validate:${activeSpec.id}:${valTick}` : null,
    async (signal) => {
      if (!activeSpec || !hostStore.client.specs) throw new Error("Spec unavailable");
      return hostStore.client.specs.validate(activeSpec.id, signal);
    },
    {
      tags: activeSpec ? [`spec:${activeSpec.id}`, "spec:"] : [],
      enabled: visible && tab === "checks" && Boolean(activeSpec),
      staleTimeMs: 10_000,
    },
  );

  if (!activeSpec) {
    return (
      <div className="sp-inspector">
        <RightEmpty scene="spec" title={t("spec.rightEmptyTitle")} text={t("spec.rightEmpty")} />
      </div>
    );
  }

  const openAgent = (agentId: string) => {
    api.go("workbench");
    api.openTab(agentKey(agentId), { dest: "workbench" });
  };

  if (tab === "agents") {
    const linked = activeSpec.linkedAgentIds
      .map((id) => agents.find((a) => a.id === id))
      .filter((a): a is NonNullable<typeof a> => Boolean(a));

    return (
      <div className="sp-inspector">
        <div className="sp-card">
          <div className="sp-card-head">
            <span className="sp-card-title">{t("spec.runs.agents")}</span>
            <span className="sp-pill num">{linked.length}</span>
          </div>
          {linked.length === 0 ? (
            <div className="sp-muted">{t("spec.runs.empty")}</div>
          ) : (
            <div className="sp-item-list">
              {linked.map((ag) => (
                <button key={ag.id} type="button" className="sp-item-row" onClick={() => openAgent(ag.id)}>
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                    <ExecLogo executor={ag.executor} />
                    <span className="ell">{ag.title || ag.id}</span>
                  </span>
                  <span className="sp-issue-loc">{ag.state}</span>
                </button>
              ))}
            </div>
          )}
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: 4 }}>
            <button
              type="button"
              className="btn sm"
              onClick={() =>
                openSpecDispatchWizard({
                  spec: activeSpec,
                  mode: "revise",
                  executors,
                  hostStore,
                  overlays,
                  t,
                  onOpenAgent: openAgent,
                })
              }
            >
              {t("spec.reviseWithAgent")}
            </button>
            <button
              type="button"
              className="btn sm primary"
              onClick={() =>
                openSpecDispatchWizard({
                  spec: activeSpec,
                  mode: "implement",
                  executors,
                  hostStore,
                  overlays,
                  t,
                  onOpenAgent: openAgent,
                })
              }
            >
              {t("spec.implement")}
            </button>
          </div>
        </div>
      </div>
    );
  }

  // tab === "checks"
  const report = validation.data;
  const verify = activeSpec.lastVerify;

  return (
    <div className="sp-inspector">
      <div className="sp-card">
        <div className="sp-card-head">
          <span className="sp-card-title">{t("spec.verify.title")}</span>
          {verify ? (
            <span className={`sp-pill ${verify.outcome === "passed" ? "is-ok" : "is-warn"}`}>
              {t(verify.outcome === "passed" ? "spec.verify.passed" : "spec.verify.issues")}
            </span>
          ) : null}
        </div>
        {verify ? (
          <>
            <div className="sp-muted">{verify.summary}</div>
            {verify.agentId ? (
              <button
                type="button"
                className="btn sm"
                onClick={() => {
                  if (verify.agentId) openAgent(verify.agentId);
                }}
              >
                <Icon name="agent" cls="xs" />
                <span>{t("spec.runs.openAgent")}</span>
              </button>
            ) : null}
          </>
        ) : (
          <div className="sp-muted">{t("spec.verify.none")}</div>
        )}
        <button
          type="button"
          className="btn sm primary"
          onClick={() =>
            openSpecDispatchWizard({
              spec: activeSpec,
              mode: "verify",
              executors,
              hostStore,
              overlays,
              t,
              onOpenAgent: openAgent,
            })
          }
        >
          <Icon name="check" cls="sm" />
          <span>{t("spec.verifyWithReviewer")}</span>
        </button>
      </div>

      <div className="sp-card">
        <div className="sp-card-head">
          <span className="sp-card-title">{t("spec.lint.title")}</span>
          <button
            type="button"
            className="ibtn"
            aria-label={t("common.retry")}
            onClick={() => setValTick((n) => n + 1)}
          >
            <Icon name="reload" cls="xs" />
          </button>
        </div>
        {report ? (
          report.issues.length === 0 ? (
            <div className="sp-pill is-ok" style={{ alignSelf: "flex-start" }}>
              <Icon name="check" cls="xs" />
              <span>{t("spec.lint.clean")}</span>
            </div>
          ) : (
            <div className="sp-issue-list">
              {report.issues.map((issue) => (
                <button
                  key={`${issue.code}-${issue.relPath ?? ""}-${issue.line ?? 0}-${issue.message}`}
                  type="button"
                  className={`sp-issue-row${issue.severity === "warning" ? " is-warn" : ""}`}
                  onClick={() => {
                    if (issue.relPath) selectFile(issue.relPath);
                  }}
                >
                  <span>{issue.message}</span>
                  {issue.relPath ? (
                    <span className="sp-issue-loc">
                      {issue.relPath}
                      {issue.line ? `:${issue.line}` : ""}
                    </span>
                  ) : null}
                </button>
              ))}
            </div>
          )
        ) : (
          <div className="sp-muted">…</div>
        )}
      </div>

      <div className="sp-card">
        <div className="sp-card-head">
          <span className="sp-card-title">
            {t(activeSpec.storageKind === "in_repo" ? "spec.storage.inRepo" : "spec.storage.managed")}
          </span>
          {activeSpec.taskTotal > 0 ? (
            <span className="sp-pill num">
              {activeSpec.taskDone}/{activeSpec.taskTotal}
            </span>
          ) : null}
        </div>
        <div className="sp-path-code" title={activeSpec.rootPath}>
          {activeSpec.rootPath.split("/").slice(-3).join("/")}
        </div>
      </div>
    </div>
  );
}
