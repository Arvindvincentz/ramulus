// Guided dialogs & wizards for Spec creation, implementation dispatch, and independent verification.
// Uses shared Workbench .dlg.wiz, WizardOptionCard & WizardToggleList (zero naked <select>).
import type { HostStore } from "@ramulus/client";
import type {
  ExecutorId,
  ExecutorInfo,
  Spec,
  SpecDispatchMode,
  SpecImplementTarget,
  SpecScope,
  SpecTemplate,
  Workspace,
} from "@ramulus/core";
import { useId, useMemo, useState } from "react";
import { runCommand, useHostTree } from "../../host.tsx";
import type { T } from "../../i18n.tsx";
import { ExecLogo } from "../../icons.tsx";
import { copyClientText } from "../../platform-io.ts";
import type { Overlays } from "../../ui/overlays.tsx";
import {
  WizardFooter,
  WizardHead,
  WizardOptionCard,
  WizardOptionGroup,
  WizardStep,
  WizardToggleList,
  WizardToggleRow,
} from "../../ui/Wizard.tsx";
import { suiteShortTitle } from "../../workbench/DraftOrchPickers.tsx";
import { defaultExecutor } from "../../workbench/model/composer.ts";

function useProjectWorkspaces(fallback?: readonly Workspace[]) {
  const live = useHostTree((s) => s.workspaces);
  const projects = useHostTree((s) => s.projects);
  return useMemo(() => {
    const all = (live.length ? live : (fallback ?? [])).filter((w) => !w.archived);
    const personalIds = new Set(projects.filter((p) => p.personal).map((p) => p.id));
    const nonPersonal = all.filter((w) => !personalIds.has(w.projectId));
    return nonPersonal.length > 0 ? nonPersonal : all;
  }, [fallback, live, projects]);
}

function NewSpecWizardBody({
  defaultWorkspaceId,
  workspaces: fallbackWorkspaces,
  hostStore,
  overlays,
  t,
  onCreated,
  close,
}: {
  defaultWorkspaceId?: string | null | undefined;
  workspaces?: readonly Workspace[] | undefined;
  hostStore: HostStore;
  overlays: Overlays;
  t: T;
  onCreated?: (specId: string, primaryFile?: string) => void;
  close: () => void;
}) {
  const titleId = useId();
  const summaryId = useId();
  const subPathId = useId();
  const workspaces = useProjectWorkspaces(fallbackWorkspaces);
  const [title, setTitle] = useState("");
  const [summary, setSummary] = useState("");
  const [scope, setScope] = useState<SpecScope>(workspaces.length > 0 ? "project" : "global");
  const [workspaceId, setWorkspaceId] = useState<string>(
    () =>
      (defaultWorkspaceId && workspaces.some((w) => w.id === defaultWorkspaceId)
        ? defaultWorkspaceId
        : workspaces[0]?.id) ?? "",
  );
  const [saveInRepo, setSaveInRepo] = useState(false);
  const [inRepoSubPath, setInRepoSubPath] = useState("specs");
  const [template, setTemplate] = useState<SpecTemplate>("standard");
  const [busy, setBusy] = useState(false);

  const selectedWs = workspaces.find((w) => w.id === workspaceId) ?? workspaces[0] ?? null;

  const submit = async () => {
    if (busy || !title.trim()) return;
    setBusy(true);
    try {
      const res = await runCommand(hostStore, "spec.create", {
        scope,
        projectId: scope === "project" ? (selectedWs?.projectId ?? null) : null,
        workspaceId: scope === "project" ? (selectedWs?.id ?? null) : null,
        storageKind: scope === "project" && saveInRepo && selectedWs ? "in_repo" : "managed",
        ...(scope === "project" && saveInRepo ? { inRepoSubPath: inRepoSubPath.trim() || "specs" } : {}),
        title: title.trim(),
        template,
        summary: summary.trim(),
      });
      if (res.error) {
        overlays.toast(res.error, { kind: "err" });
        return;
      }
      const specId = res.receipt?.result?.specId;
      const primaryFile = res.receipt?.result?.primaryFile;
      if (specId) onCreated?.(specId, primaryFile);
      close();
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      className="wiz-form"
      onSubmit={(ev) => {
        ev.preventDefault();
        void submit();
      }}
    >
      <WizardStep stepKey="new-spec">
        <div className="field sp-wiz-field">
          <label htmlFor={titleId}>{t("spec.createChangeName")}</label>
          <input
            id={titleId}
            className="input"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder={t("spec.newSpec")}
            required
          />
        </div>

        <div className="field sp-wiz-field">
          <label htmlFor={summaryId}>{t("spec.wizard.extraLabel")}</label>
          <textarea
            id={summaryId}
            className="input"
            rows={2}
            value={summary}
            onChange={(e) => setSummary(e.target.value)}
          />
        </div>

        <WizardOptionGroup label={t("spec.wizard.scopeStep")} layout="grid">
          <WizardOptionCard
            icon="folder"
            title={t("spec.scope.project")}
            description={t("spec.storage.managed")}
            selected={scope === "project"}
            onSelect={() => setScope("project")}
          />
          <WizardOptionCard
            icon="globe"
            title={t("spec.scope.global")}
            description={t("spec.wizard.globalSharedDesc")}
            selected={scope === "global"}
            onSelect={() => setScope("global")}
          />
        </WizardOptionGroup>

        {scope === "project" && workspaces.length > 0 ? (
          <>
            <div className="field sp-wiz-field">
              <span className="lbl">{t("spec.wizard.workspaceField")}</span>
              <div className="sp-wiz-chips">
                {workspaces.slice(0, 12).map((w) => (
                  <button
                    key={w.id}
                    type="button"
                    className={`sp-pill${selectedWs?.id === w.id ? " is-accent" : ""}`}
                    onClick={() => setWorkspaceId(w.id)}
                  >
                    {w.name}
                    {w.branch ? ` · ${w.branch}` : ""}
                  </button>
                ))}
              </div>
            </div>

            <WizardToggleList>
              <WizardToggleRow
                icon="branch"
                title={t("spec.wizard.inRepoToggle")}
                description={t("spec.wizard.inRepoDesc")}
                checked={saveInRepo}
                onChange={setSaveInRepo}
              />
            </WizardToggleList>

            {saveInRepo ? (
              <div className="field sp-wiz-field">
                <label htmlFor={subPathId}>{t("spec.wizard.subpathField")}</label>
                <input
                  id={subPathId}
                  className="input"
                  value={inRepoSubPath}
                  onChange={(e) => setInRepoSubPath(e.target.value)}
                  placeholder="specs"
                />
              </div>
            ) : null}
          </>
        ) : null}

        <WizardOptionGroup label={t("spec.kind")} layout="grid">
          <WizardOptionCard
            icon="spec"
            title={t("spec.wizard.templateStandard")}
            description="proposal · design · spec · tasks"
            badge={t("knowledge.recommended")}
            selected={template === "standard"}
            onSelect={() => setTemplate("standard")}
          />
          <WizardOptionCard
            icon="file"
            title={t("spec.wizard.templateSingle")}
            description="spec.md"
            selected={template === "single"}
            onSelect={() => setTemplate("single")}
          />
        </WizardOptionGroup>
      </WizardStep>
      <WizardFooter onCancel={close} primaryLabel={t("spec.newSpec")} primaryDisabled={busy || !title.trim()} />
    </form>
  );
}

export function openNewSpecWizard(opts: {
  defaultWorkspaceId?: string | null | undefined;
  workspaces?: readonly Workspace[] | undefined;
  hostStore: HostStore;
  overlays: Overlays;
  t: T;
  onCreated?: (specId: string, primaryFile?: string) => void;
}): void {
  opts.overlays.dialog((close) => <NewSpecWizardBody {...opts} close={close} />, {
    title: opts.t("spec.wizard.newTitle"),
    cls: "wiz wide",
  });
}

function SpecDispatchWizardBody({
  spec,
  mode,
  executors: fallbackExecutors,
  hostStore,
  overlays,
  t,
  onOpenAgent,
  close,
}: {
  spec: Spec;
  mode: SpecDispatchMode;
  executors?: readonly ExecutorInfo[] | undefined;
  hostStore: HostStore;
  overlays: Overlays;
  t: T;
  onOpenAgent?: (agentId: string) => void;
  close: () => void;
}) {
  const extraId = useId();
  const workspaces = useProjectWorkspaces();
  const liveExecutors = useHostTree((s) => s.executors);
  const executors = liveExecutors.length ? liveExecutors : (fallbackExecutors ?? []);
  const [target, setTarget] = useState<SpecImplementTarget>("worktree_agent");
  const [suiteName, setSuiteName] = useState("spec-driven");
  const [workspaceId, setWorkspaceId] = useState<string>(() => spec.workspaceId ?? workspaces[0]?.id ?? "");
  const [executorId, setExecutorId] = useState<ExecutorId>(
    () => defaultExecutor(executors, null)?.id ?? executors[0]?.id ?? "claude",
  );
  const [instructions, setInstructions] = useState("");
  const [busy, setBusy] = useState(false);

  const isImplement = mode === "implement";
  const isVerify = mode === "verify";

  const submit = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const res = await runCommand(hostStore, "spec.dispatch", {
        specId: spec.id,
        mode,
        target: isImplement ? target : "single_agent",
        workspaceId: workspaceId || null,
        suiteName: isImplement && target === "suite_dag" ? suiteName : null,
        executor: target === "draft" && isImplement ? null : executorId,
        instructions: instructions.trim(),
      });
      if (res.error) {
        overlays.toast(res.error, { kind: "err" });
        return;
      }
      const draftPrompt = res.receipt?.result?.draftPrompt;
      if (draftPrompt) {
        await copyClientText(draftPrompt);
        overlays.toast(t("spec.wizard.draftTitle"), { kind: "ok" });
      }
      const agentId = res.receipt?.result?.agentId;
      if (agentId) onOpenAgent?.(agentId);
      close();
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      className="wiz-form"
      onSubmit={(ev) => {
        ev.preventDefault();
        void submit();
      }}
    >
      <WizardStep stepKey={mode}>
        <WizardHead
          title={
            isVerify
              ? t("spec.wizard.verifyTitle")
              : isImplement
                ? t("spec.wizard.dispatchHead")
                : t("spec.reviseWithAgent")
          }
          sub={
            isVerify
              ? t("spec.wizard.verifySub")
              : isImplement
                ? t("spec.wizard.dispatchSub")
                : t("spec.planningBoundary")
          }
        />

        {isImplement ? (
          <WizardOptionGroup label={t("spec.wizard.modeStep")} layout="grid">
            <WizardOptionCard
              icon="branch"
              title={t("spec.wizard.worktreeTitle")}
              description={t("spec.wizard.worktreeDesc")}
              badge={t("knowledge.recommended")}
              selected={target === "worktree_agent"}
              onSelect={() => setTarget("worktree_agent")}
            />
            <WizardOptionCard
              icon="agent"
              title={t("spec.wizard.singleTitle")}
              description={t("spec.wizard.singleDesc")}
              selected={target === "single_agent"}
              onSelect={() => setTarget("single_agent")}
            />
            <WizardOptionCard
              icon="spec"
              title={t("spec.wizard.suiteTitle")}
              description={t("spec.wizard.suiteDesc")}
              selected={target === "suite_dag"}
              onSelect={() => setTarget("suite_dag")}
            />
            <WizardOptionCard
              icon="copy"
              title={t("spec.wizard.draftTitle")}
              description={t("spec.wizard.draftDesc")}
              selected={target === "draft"}
              onSelect={() => setTarget("draft")}
            />
          </WizardOptionGroup>
        ) : null}

        {isImplement && target === "suite_dag" ? (
          <div className="field sp-wiz-field">
            <span className="lbl">{t("spec.wizard.suiteLabel")}</span>
            <div className="sp-wiz-chips">
              {["spec-driven", "parallel-fanout", "pipeline"].map((s) => (
                <button
                  key={s}
                  type="button"
                  className={`sp-pill${suiteName === s ? " is-accent" : ""}`}
                  onClick={() => setSuiteName(s)}
                >
                  {suiteShortTitle(t, s)}
                </button>
              ))}
            </div>
          </div>
        ) : null}

        {!spec.workspaceId && workspaces.length > 0 ? (
          <div className="field sp-wiz-field">
            <span className="lbl">{t("spec.wizard.workspaceField")}</span>
            <div className="sp-wiz-chips">
              {workspaces.slice(0, 10).map((w) => (
                <button
                  key={w.id}
                  type="button"
                  className={`sp-pill${workspaceId === w.id ? " is-accent" : ""}`}
                  onClick={() => setWorkspaceId(w.id)}
                >
                  {w.name}
                </button>
              ))}
            </div>
          </div>
        ) : null}

        {!(isImplement && target === "draft") && executors.length > 0 ? (
          <div className="field sp-wiz-field">
            <span className="lbl">{t("knowledge.picker.agentField")}</span>
            <div className="sp-wiz-chips">
              {executors.map((ex) => (
                <button
                  key={ex.id}
                  type="button"
                  className={`sp-pill${executorId === ex.id ? " is-accent" : ""}`}
                  onClick={() => setExecutorId(ex.id)}
                >
                  <ExecLogo executor={ex.id} />
                  <span>{ex.name}</span>
                </button>
              ))}
            </div>
          </div>
        ) : null}

        <div className="field sp-wiz-field">
          <label htmlFor={extraId}>{t("spec.wizard.extraLabel")}</label>
          <textarea
            id={extraId}
            className="input"
            rows={3}
            value={instructions}
            onChange={(e) => setInstructions(e.target.value)}
          />
        </div>
      </WizardStep>
      <WizardFooter
        onCancel={close}
        primaryLabel={
          isVerify ? t("spec.wizard.verifyBtn") : isImplement ? t("spec.wizard.dispatchBtn") : t("spec.reviseWithAgent")
        }
        primaryDisabled={busy}
      />
    </form>
  );
}

export function openSpecDispatchWizard(opts: {
  spec: Spec;
  mode: SpecDispatchMode;
  executors?: readonly ExecutorInfo[] | undefined;
  hostStore: HostStore;
  overlays: Overlays;
  t: T;
  onOpenAgent?: (agentId: string) => void;
}): void {
  const heading =
    opts.mode === "verify"
      ? opts.t("spec.wizard.verifyTitle")
      : opts.mode === "implement"
        ? opts.t("spec.wizard.dispatchTitle")
        : opts.t("spec.reviseWithAgent");
  opts.overlays.dialog((close) => <SpecDispatchWizardBody {...opts} close={close} />, {
    title: `${heading} · ${opts.spec.title}`,
    cls: "wiz wide",
  });
}
