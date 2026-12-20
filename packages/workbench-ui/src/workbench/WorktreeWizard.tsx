// Guided 2-step Git Worktree creation wizard (DESIGN.md · .dlg.wiz surface grammar):
// supports multi-level sub-worktrees, new vs existing branch modes, true <worktreesRoot> path preview,
// detached-HEAD safe defaults, and outcome_unknown reconciliation.
import { newCommandId } from "@ramulus/client";
import type { EntityAvatar as EntityAvatarModel, Workspace } from "@ramulus/core";
import { useEffect, useMemo, useState } from "react";
import { runCommand, useHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { buildWorktreeForest, formatWorkspacePath } from "../model/tree.ts";
import type { ShellApi } from "../shell/api.ts";
import { useShell } from "../shell/context.ts";
import { EntityAvatar, WorkspaceAvatar } from "../ui/EntityAvatar.tsx";
import {
  WizardDone,
  WizardFacts,
  WizardFooter,
  WizardHead,
  WizardOptionCard,
  WizardOptionGroup,
  WizardRail,
  WizardStep,
} from "../ui/Wizard.tsx";
import { openIdentityPickerDialog } from "./IdentityPickerDialog.tsx";
import { defaultWorktreeBaseRef, useWorkspaceGitBranches } from "./model/worktree-telemetry.ts";

export function openWorktreeWizard(api: ShellApi, sourceWorkspace: Workspace) {
  api.overlays.dialog((close) => <WorktreeWizardBody sourceWorkspace={sourceWorkspace} close={close} />, {
    title: api.t("wt.wizard.title"),
    cls: "wiz",
  });
}

function slugifyBranchPreview(raw: string): string {
  return (
    raw
      .toLowerCase()
      .replaceAll(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "worktree"
  );
}

function WorktreeWizardBody({ sourceWorkspace, close }: { sourceWorkspace: Workspace; close: () => void }) {
  const api = useShell();
  const t = useT();
  const workspaces = useHostTree((s) => s.workspaces);

  // Strictly filter to real Git repositories/worktrees (eliminating non-Git false positives).
  const gitForest = useMemo(() => {
    const candidates = workspaces.filter((w) => !w.archived && !w.unavailable && w.git !== null && w.git !== undefined);
    return buildWorktreeForest(candidates);
  }, [workspaces]);

  const [step, setStep] = useState(0);
  const [sourceId, setSourceId] = useState(sourceWorkspace.id);
  const source = gitForest.find((n) => n.ws.id === sourceId)?.ws ?? sourceWorkspace;
  const branchesRes = useWorkspaceGitBranches(source, true);
  const [branchMode, setBranchMode] = useState<"new" | "existing">("new");
  const [branch, setBranch] = useState("");
  const [existingBranch, setExistingBranch] = useState("");
  const [customBaseRef, setCustomBaseRef] = useState<string | null>(null);
  const defaultBaseRef = defaultWorktreeBaseRef(branchesRes.data, source.branch);
  const baseRef = customBaseRef ?? defaultBaseRef;
  const [name, setName] = useState("");
  const [customPath, setCustomPath] = useState("");
  const [avatar, setAvatar] = useState<EntityAvatarModel | null>(null);
  const [busy, setBusy] = useState(false);
  const [reconciling, setReconciling] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [unknownOpId, setUnknownOpId] = useState<string | null>(null);
  const [created, setCreated] = useState<{ workspaceId: string; branch: string; path: string } | null>(null);

  const availableExistingBranches = useMemo(() => {
    const local = branchesRes.data?.local ?? [];
    return local.filter((b) => !b.worktreePath);
  }, [branchesRes.data?.local]);

  useEffect(() => {
    if (branchMode === "existing" && !existingBranch && availableExistingBranches[0]) {
      setExistingBranch(availableExistingBranches[0].name);
    }
  }, [availableExistingBranches, branchMode, existingBranch]);

  const steps = useMemo(
    () => [
      { id: "branch", label: t("wt.wizard.step1") },
      { id: "dest", label: t("wt.wizard.step2") },
    ],
    [t],
  );

  const cleanBranch = (branchMode === "existing" ? existingBranch : branch).trim();
  const slug = slugifyBranchPreview(cleanBranch || name.trim());
  const defaultBaseDir = branchesRes.data?.defaultWorktreeDir;
  const effectivePath = customPath.trim() || (defaultBaseDir ? `${defaultBaseDir}/${slug}` : `${source.path}-${slug}`);
  const effectiveName = name.trim() || cleanBranch;

  const submit = async () => {
    if (busy || !cleanBranch) return;
    setBusy(true);
    setError(null);
    setUnknownOpId(null);
    const cmdId = newCommandId();
    const res = await runCommand(
      api.host,
      "worktree.create",
      {
        sourceWorkspaceId: source.id,
        branch: cleanBranch,
        createBranch: branchMode === "new",
        baseRef: branchMode === "new" ? baseRef.trim() || null : null,
        path: customPath.trim() || null,
        name: effectiveName || null,
        projectId: source.projectId,
        ...(avatar ? { avatar } : {}),
        grantToCaller: false,
      },
      cmdId,
    );
    setBusy(false);
    const fencedOpId =
      res.receipt?.result?.operationId ??
      api.host
        .getState()
        .worktreeOps?.find((op) => op.commandId === cmdId && (op.status === "unknown" || op.status === "pending"))
        ?.id ??
      null;
    if (res.transportUnknown || res.receipt?.error?.code === "worktree_destination_fenced") {
      setUnknownOpId(fencedOpId);
      setError(res.error ?? t("wt.wizard.unknownBody"));
      return;
    }
    if (res.error) {
      setError(res.error);
      return;
    }
    const workspaceId = res.receipt?.result?.workspaceId ?? "";
    const resolvedPath = res.receipt?.result?.path ?? effectivePath;
    setCreated({ workspaceId, branch: cleanBranch, path: resolvedPath });
  };

  const reconcileUnknown = async () => {
    if (!unknownOpId || reconciling) return;
    setReconciling(true);
    const res = await runCommand(api.host, "worktree.reconcile", { operationId: unknownOpId }, newCommandId());
    setReconciling(false);
    if (res.error) {
      setError(res.error);
      return;
    }
    setUnknownOpId(null);
    setError(null);
    const wsId = res.receipt?.result?.workspaceId ?? "";
    if (wsId) {
      setCreated({ workspaceId: wsId, branch: cleanBranch, path: effectivePath });
    } else {
      api.overlays.toast(t("orch.reconciled"), { kind: "ok" });
    }
  };

  if (created) {
    return (
      <WizardDone
        icon="branch"
        title={t("wt.wizard.doneTitle")}
        sub={t("wt.wizard.doneSub", { branch: created.branch })}
        detail={
          <WizardFacts
            items={[
              { label: t("wt.wizard.branch"), value: created.branch, mono: true },
              { label: t("wt.wizard.path"), value: created.path, mono: true },
            ]}
          />
        }
        actions={
          <>
            <button
              type="button"
              className="btn"
              onClick={() => {
                if (created.workspaceId) api.ui.getState().set(() => ({ ws: created.workspaceId }));
                close();
              }}
            >
              <Icon name="folder" cls="sm" />
              <span>{t("wt.wizard.openHere")}</span>
            </button>
            <button
              type="button"
              className="btn primary"
              onClick={() => {
                close();
                if (created.workspaceId) api.actions.newAgent(created.workspaceId);
              }}
            >
              <Icon name="edit" cls="sm" />
              <span>{t("wt.wizard.newAgentHere")}</span>
            </button>
          </>
        }
      />
    );
  }

  return (
    <form
      className="wiz-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (step === 0) {
          if (cleanBranch) setStep(1);
        } else {
          void submit();
        }
      }}
    >
      <WizardRail steps={steps} current={step} highest={step} onSelect={setStep} disabled={busy} />

      {step === 0 ? (
        <WizardStep stepKey="branch">
          <WizardHead title={t("wt.wizard.step1Head")} sub={t("wt.wizard.step1Sub")} />
          {gitForest.length > 1 ? (
            <div className="field">
              <span className="lbl">{t("wt.wizard.sourceRepo")}</span>
              <div className="wt-wiz-source-scroll">
                <WizardOptionGroup mode="radio" layout="stack" label={t("wt.wizard.sourceRepo")}>
                  {gitForest.map(({ ws: w, depth, parentBranch }) => {
                    const src = api.host.directory?.sourceForWorkspace(w.id);
                    const hostLabel = src && !src.local ? `${src.name} · ` : "";
                    const lineage =
                      depth >= 1 && parentBranch ? ` · ${t("wt.lineageFrom", { branch: parentBranch })}` : "";
                    return (
                      <WizardOptionCard
                        key={w.id}
                        compact
                        leading={<WorkspaceAvatar workspace={w} size="lg" worktreeBadge />}
                        title={w.name}
                        description={`${hostLabel}${w.branch ?? "HEAD"}${lineage} · ${formatWorkspacePath(w.path)}`}
                        selected={w.id === source.id}
                        onSelect={() => {
                          setSourceId(w.id);
                          setCustomBaseRef(null);
                          setExistingBranch("");
                        }}
                      />
                    );
                  })}
                </WizardOptionGroup>
              </div>
            </div>
          ) : null}

          <div className="field">
            <span className="lbl">{t("wt.wizard.mode")}</span>
            <WizardOptionGroup mode="radio" layout="grid" label={t("wt.wizard.mode")}>
              <WizardOptionCard
                compact
                icon="plus"
                title={t("wt.wizard.modeNew")}
                description={t("wt.wizard.modeNewDesc")}
                selected={branchMode === "new"}
                onSelect={() => setBranchMode("new")}
              />
              <WizardOptionCard
                compact
                icon="branch"
                title={t("wt.wizard.modeExisting")}
                description={t("wt.wizard.modeExistingDesc")}
                selected={branchMode === "existing"}
                onSelect={() => setBranchMode("existing")}
              />
            </WizardOptionGroup>
          </div>

          {branchMode === "new" ? (
            <>
              <label className="field">
                <span className="lbl">{t("wt.wizard.branch")}</span>
                <input
                  type="text"
                  className="input mono"
                  required
                  placeholder={t("wt.wizard.branchPlaceholder")}
                  value={branch}
                  onChange={(e) => setBranch(e.target.value)}
                />
              </label>
              <label className="field">
                <span className="lbl">{t("wt.wizard.baseRef")}</span>
                <input
                  type="text"
                  className="input mono"
                  value={baseRef}
                  onChange={(e) => {
                    setCustomBaseRef(e.target.value);
                  }}
                />
              </label>
            </>
          ) : (
            <div className="field">
              <span className="lbl">{t("wt.wizard.existingBranch")}</span>
              {availableExistingBranches.length > 0 ? (
                <div className="wt-wiz-source-scroll">
                  <WizardOptionGroup mode="radio" layout="stack" label={t("wt.wizard.existingBranch")}>
                    {availableExistingBranches.map((b) => (
                      <WizardOptionCard
                        key={b.name}
                        compact
                        icon="branch"
                        title={b.name}
                        description={
                          b.upstream
                            ? `${b.upstream}${b.ahead || b.behind ? ` (+${b.ahead ?? 0}/-${b.behind ?? 0})` : ""}`
                            : undefined
                        }
                        selected={existingBranch === b.name}
                        onSelect={() => setExistingBranch(b.name)}
                      />
                    ))}
                  </WizardOptionGroup>
                </div>
              ) : (
                <input
                  type="text"
                  className="input mono"
                  required
                  placeholder={t("wt.wizard.noAvailableBranches")}
                  value={existingBranch}
                  onChange={(e) => setExistingBranch(e.target.value)}
                />
              )}
            </div>
          )}
        </WizardStep>
      ) : (
        <WizardStep stepKey="dest">
          <WizardHead title={t("wt.wizard.step2Head")} sub={t("wt.wizard.step2Sub")} />
          <div className="id-draft-bar">
            <EntityAvatar
              avatar={avatar}
              name={cleanBranch || effectiveName || source.name}
              seed={`${source.id}:${cleanBranch || effectiveName}`}
              githubOwner={source.git?.github?.owner ?? null}
              resourceId={source.id}
              isBranch
              worktreeBadge
              size="lg"
            />
            <div className="id-draft-copy">
              <b className="ell">{effectiveName || cleanBranch}</b>
              <span>{t("avatar.worktreeHint")}</span>
            </div>
            <button
              type="button"
              className="btn sm"
              onClick={() =>
                openIdentityPickerDialog(api, {
                  kind: "worktree",
                  resourceId: source.id,
                  name: effectiveName || cleanBranch || source.name,
                  branch: cleanBranch || null,
                  seed: `${source.id}:${cleanBranch || effectiveName}`,
                  detectedGitHub: source.git?.github ?? null,
                  currentAvatar: avatar,
                  onSave: async (next) => {
                    setAvatar(next);
                    return null;
                  },
                })
              }
            >
              <Icon name="palette" cls="xs" />
              <span>{t("avatar.customizeShort")}</span>
            </button>
          </div>
          <label className="field">
            <span className="lbl">{t("wt.wizard.name")}</span>
            <input
              type="text"
              className="input"
              placeholder={cleanBranch}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </label>
          <label className="field">
            <span className="lbl">{t("wt.wizard.path")}</span>
            <input
              type="text"
              className="input mono"
              placeholder={effectivePath}
              value={customPath}
              onChange={(e) => setCustomPath(e.target.value)}
            />
            <span className="help">{t("wt.wizard.pathHint")}</span>
          </label>
          <WizardFacts
            items={[
              { label: t("wt.wizard.sourceRepo"), value: source.name },
              { label: t("wt.wizard.branch"), value: cleanBranch, mono: true },
              ...(branchMode === "new"
                ? [{ label: t("wt.wizard.baseRef"), value: baseRef.trim() || "HEAD", mono: true }]
                : []),
              { label: t("wt.wizard.path"), value: effectivePath, mono: true },
            ]}
          />
          {unknownOpId ? (
            <div className="notice" role="status">
              <Icon name="info" cls="sm" />
              <span className="grow">
                <strong>{t("wt.wizard.unknownTitle")}</strong> — {error ?? t("wt.wizard.unknownBody")}
              </span>
              <button
                type="button"
                className="btn xs primary"
                disabled={reconciling}
                onClick={() => void reconcileUnknown()}
              >
                {reconciling ? <span className="spin" /> : <Icon name="reload" cls="xs" />}
                <span>{t("orch.reconcile")}</span>
              </button>
            </div>
          ) : error ? (
            <div className="notice err" role="alert">
              <Icon name="info" cls="sm" />
              <span>{error}</span>
            </div>
          ) : null}
        </WizardStep>
      )}

      <WizardFooter
        onBack={step > 0 ? () => setStep(0) : undefined}
        backDisabled={busy}
        onCancel={step === 0 ? close : undefined}
        cancelDisabled={busy}
        primaryLabel={step === 0 ? t("plans.next") : busy ? t("wt.wizard.creating") : t("wt.wizard.create")}
        primaryArrow={step === 0}
        primaryDisabled={step === 0 ? !cleanBranch : busy || !cleanBranch}
      />
    </form>
  );
}
