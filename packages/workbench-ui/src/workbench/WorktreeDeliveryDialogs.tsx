// Guided Worktree Delivery Hub dialogs (Sync Base, Merge, Push & Create PR)
// following DESIGN.md `.dlg.wiz` surface grammar.
import "./orchestration-cards.css";
import { newCommandId } from "@ramulus/client";
import type { Workspace } from "@ramulus/core";
import { useMemo, useState } from "react";
import { formatUserError } from "../errors.ts";
import { runCommand, useHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { findWorktreeParent } from "../model/tree.ts";
import { nativeCliLinks } from "../native-cli-links.ts";
import { openExternalUrl } from "../platform-io.ts";
import type { ShellApi } from "../shell/api.ts";
import { useShell } from "../shell/context.ts";
import { WorkspaceAvatar } from "../ui/EntityAvatar.tsx";
import {
  WizardDone,
  WizardFacts,
  WizardFooter,
  WizardHead,
  WizardOptionCard,
  WizardOptionGroup,
  WizardRail,
  WizardStep,
  WizardToggleList,
  WizardToggleRow,
} from "../ui/Wizard.tsx";
import { diffKey } from "./keys.ts";
import { useWorktreePrStatus } from "./model/worktree-telemetry.ts";

function openUrl(api: ShellApi, url: string) {
  openExternalUrl(url, api.platform);
}

function activeChildrenOf(ws: Workspace, workspaces: readonly Workspace[]): Workspace[] {
  return workspaces.filter(
    (other) => !other.archived && other.id !== ws.id && other.hostId === ws.hostId && other.originWorkspaceId === ws.id,
  );
}

// ── 1. Sync Base Dialog ─────────────────────────────────────────────────────
export function openWorktreeSyncDialog(api: ShellApi, ws: Workspace, onDone?: () => void) {
  api.overlays.dialog((close) => <WorktreeSyncBody ws={ws} close={close} onDone={onDone} />, {
    title: api.t("wt.sync.title"),
    cls: "wiz",
  });
}

function WorktreeSyncBody({
  ws,
  close,
  onDone,
}: {
  ws: Workspace;
  close: () => void;
  onDone?: (() => void) | undefined;
}) {
  const api = useShell();
  const t = useT();
  const workspaces = useHostTree((s) => s.workspaces);
  const parentWs = useMemo(() => findWorktreeParent(ws, workspaces), [ws, workspaces]);
  const primaryWs = useMemo(
    () =>
      workspaces.find(
        (w) =>
          !w.archived && w.id !== ws.id && w.hostId === ws.hostId && w.git?.repoKey === ws.git?.repoKey && w.primary,
      ) ?? null,
    [workspaces, ws],
  );

  const defaultFrom = ws.baseRef ?? parentWs?.branch ?? primaryWs?.branch ?? "main";
  const [fromRef, setFromRef] = useState(defaultFrom);
  const [strategy, setStrategy] = useState<"rebase" | "merge">("rebase");
  const [leaveConflicts, setLeaveConflicts] = useState(false);
  const [busy, setBusy] = useState(false);
  const [previewBusy, setPreviewBusy] = useState(false);
  const [preview, setPreview] = useState<{ clean: boolean; files: string[] } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const runDryPreview = async () => {
    const cleanRef = fromRef.trim();
    if (!cleanRef || previewBusy) return;
    setPreviewBusy(true);
    setError(null);
    try {
      const targetForCheck =
        workspaces.find(
          (w) => !w.archived && w.hostId === ws.hostId && w.git?.repoKey === ws.git?.repoKey && w.branch === cleanRef,
        ) ?? parentWs;
      if (targetForCheck && api.host.client.worktreeCheckConflicts) {
        const check = await api.host.client.worktreeCheckConflicts(targetForCheck.id, ws.id);
        setPreview({ clean: check.clean, files: check.conflictedFiles });
      } else {
        const res = await runCommand(
          api.host,
          "worktree.sync",
          { workspaceId: ws.id, fromRef: cleanRef, strategy, dryRun: true, leaveConflicts: false },
          newCommandId(),
        );
        if (res.error) setError(res.error);
        else setPreview({ clean: res.receipt?.result?.clean === "true", files: [] });
      }
    } catch (err) {
      setError(formatUserError(err, t));
    } finally {
      setPreviewBusy(false);
    }
  };

  const submit = async () => {
    const cleanRef = fromRef.trim();
    if (!cleanRef || busy) return;
    setBusy(true);
    setError(null);
    const res = await runCommand(
      api.host,
      "worktree.sync",
      { workspaceId: ws.id, fromRef: cleanRef, strategy, dryRun: false, leaveConflicts },
      newCommandId(),
    );
    setBusy(false);
    if (res.error) {
      setError(res.error);
      return;
    }
    api.overlays.toast(t("wt.sync.done", { branch: ws.branch ?? ws.name, from: cleanRef }), { kind: "ok" });
    onDone?.();
    close();
  };

  return (
    <form
      className="wiz-form"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <WizardStep stepKey="sync">
        <WizardHead title={t("wt.sync.title")} sub={t("wt.sync.sub", { branch: ws.branch ?? ws.name })} />
        <label className="field">
          <span className="lbl">{t("wt.sync.baseRef")}</span>
          <div className="wt-inline-field">
            <input
              type="text"
              className="input mono"
              value={fromRef}
              onChange={(e) => {
                setFromRef(e.target.value);
                setPreview(null);
              }}
              required
            />
            {primaryWs?.branch && primaryWs.branch !== fromRef ? (
              <button
                type="button"
                className="btn sm ghost"
                onClick={() => {
                  if (!primaryWs.branch) return;
                  setFromRef(primaryWs.branch);
                  setPreview(null);
                }}
              >
                {t("wt.sync.switchPrimary", { branch: primaryWs.branch })}
              </button>
            ) : null}
            <button
              type="button"
              className="btn sm"
              disabled={previewBusy || !fromRef.trim()}
              onClick={() => void runDryPreview()}
            >
              {previewBusy ? <span className="spin" /> : <Icon name="checks" cls="xs" />}
              <span>{t("wt.sync.dryRun")}</span>
            </button>
          </div>
        </label>

        {preview ? (
          <div className={`notice ${preview.clean ? "ok" : "err"}`} role="status">
            <Icon name={preview.clean ? "check" : "info"} cls="sm" />
            <div className="wt-conflict-box">
              <span>
                {preview.clean
                  ? t("wt.delivery.conflictCleanBanner", { base: fromRef })
                  : t("wt.delivery.conflictBanner", { n: preview.files.length || 1, base: fromRef })}
              </span>
              {preview.files.length > 0 ? (
                <div className="orch-artifacts">
                  {preview.files.map((file) => (
                    <button
                      key={file}
                      type="button"
                      className="orch-artifact-pill is-err"
                      onClick={() => {
                        close();
                        api.openTab(diffKey(ws.id, "unstaged", file), { dest: "workbench", beside: true });
                      }}
                    >
                      <Icon name="commit" cls="xs" />
                      <span className="mono">{file}</span>
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
          </div>
        ) : null}

        <div className="field">
          <span className="lbl">{t("wt.sync.strategy")}</span>
          <WizardOptionGroup mode="radio" layout="grid" label={t("wt.sync.strategy")}>
            <WizardOptionCard
              compact
              icon="branch"
              title={t("wt.sync.rebase")}
              description={t("wt.sync.rebaseDesc")}
              selected={strategy === "rebase"}
              onSelect={() => setStrategy("rebase")}
            />
            <WizardOptionCard
              compact
              icon="commit"
              title={t("wt.sync.merge")}
              description={t("wt.sync.mergeDesc")}
              selected={strategy === "merge"}
              onSelect={() => setStrategy("merge")}
            />
          </WizardOptionGroup>
        </div>

        <WizardToggleList>
          <WizardToggleRow
            icon="agent"
            title={t("wt.sync.leaveConflicts")}
            description={t("wt.sync.leaveConflictsDesc")}
            checked={leaveConflicts}
            onChange={setLeaveConflicts}
          />
        </WizardToggleList>

        {error ? (
          <div className="notice err" role="alert">
            <Icon name="info" cls="sm" />
            <span>{error}</span>
          </div>
        ) : null}
      </WizardStep>
      <WizardFooter
        onCancel={close}
        cancelDisabled={busy}
        primaryLabel={busy ? t("wt.sync.running") : t("wt.sync.run")}
        primaryDisabled={busy || !fromRef.trim()}
      />
    </form>
  );
}

// ── 2. Merge Worktree Wizard (.dlg.wiz) ─────────────────────────────────────
export function openWorktreeMergeDialog(api: ShellApi, ws: Workspace, onDone?: () => void) {
  api.overlays.dialog((close) => <WorktreeMergeBody ws={ws} close={close} onDone={onDone} />, {
    title: api.t("wt.merge.title"),
    cls: "wiz",
  });
}

function WorktreeMergeBody({
  ws,
  close,
  onDone,
}: {
  ws: Workspace;
  close: () => void;
  onDone?: (() => void) | undefined;
}) {
  const api = useShell();
  const t = useT();
  const workspaces = useHostTree((s) => s.workspaces);
  const siblings = useMemo(
    () =>
      workspaces.filter(
        (w) =>
          !w.archived &&
          !w.unavailable &&
          w.id !== ws.id &&
          w.hostId === ws.hostId &&
          w.git?.repoKey &&
          w.git.repoKey === ws.git?.repoKey,
      ),
    [workspaces, ws],
  );
  const defaultTarget = useMemo(
    () => findWorktreeParent(ws, workspaces) ?? siblings.find((w) => w.primary) ?? siblings[0] ?? null,
    [siblings, workspaces, ws],
  );
  const childWorktrees = useMemo(() => activeChildrenOf(ws, workspaces), [workspaces, ws]);

  const [step, setStep] = useState(0);
  const [targetId, setTargetId] = useState(defaultTarget?.id ?? "");
  const targetWs = siblings.find((w) => w.id === targetId) ?? defaultTarget;
  const [strategy, setStrategy] = useState<"squash" | "merge" | "ff">("squash");
  const [message, setMessage] = useState(`Merge ${ws.branch ?? ws.name}`);
  const [deleteSource, setDeleteSource] = useState(!ws.primary);
  const [deleteBranch, setDeleteBranch] = useState(!ws.primary);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const steps = useMemo(
    () => [
      { id: "target", label: t("wt.merge.step1") },
      { id: "confirm", label: t("wt.merge.step2") },
    ],
    [t],
  );

  const submit = async () => {
    if (!targetWs || busy) return;
    setBusy(true);
    setError(null);
    const res = await runCommand(
      api.host,
      "worktree.merge",
      {
        sourceWorkspaceId: ws.id,
        targetWorkspaceId: targetWs.id,
        strategy,
        message: message.trim() || null,
        deleteSource: !ws.primary && deleteSource,
        deleteBranch: !ws.primary && deleteSource && deleteBranch,
        childWorktreePolicy: "reparent",
      },
      newCommandId(),
    );
    setBusy(false);
    if (res.error) {
      setError(res.error);
      return;
    }
    const reparented = (res.receipt?.result?.reparentedWorkspaceIds ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    api.overlays.toast(t("wt.merge.done", { source: ws.branch ?? ws.name, target: targetWs.branch ?? targetWs.name }), {
      kind: "ok",
    });
    if (reparented.length > 0) {
      api.overlays.toast(t("wt.reparentedToast", { n: reparented.length, target: targetWs.branch ?? targetWs.name }), {
        kind: "info",
        ms: 4800,
      });
    }
    if (res.receipt?.result?.cleanupWarning) {
      api.overlays.toast(res.receipt.result.cleanupWarning, { kind: "err", ms: 5000 });
    }
    onDone?.();
    close();
  };

  return (
    <form
      className="wiz-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (step === 0) {
          if (targetWs) setStep(1);
        } else {
          void submit();
        }
      }}
    >
      <WizardRail steps={steps} current={step} highest={step} onSelect={setStep} disabled={busy} />
      {step === 0 ? (
        <WizardStep stepKey="target">
          <WizardHead title={t("wt.merge.step1Head")} sub={t("wt.merge.step1Sub", { branch: ws.branch ?? ws.name })} />
          <div className="field">
            <span className="lbl">{t("wt.merge.target")}</span>
            <WizardOptionGroup mode="radio" layout="stack" label={t("wt.merge.target")}>
              {siblings.map((sib) => (
                <WizardOptionCard
                  key={sib.id}
                  compact
                  leading={<WorkspaceAvatar workspace={sib} size="lg" worktreeBadge />}
                  title={sib.name}
                  description={`${sib.branch ?? "HEAD"}${sib.primary ? ` · ${t("ws.primary")}` : ""}`}
                  selected={sib.id === targetWs?.id}
                  onSelect={() => setTargetId(sib.id)}
                />
              ))}
            </WizardOptionGroup>
          </div>
          <div className="field">
            <span className="lbl">{t("wt.sync.strategy")}</span>
            <WizardOptionGroup mode="radio" layout="stack" label={t("wt.sync.strategy")}>
              <WizardOptionCard
                compact
                icon="commit"
                title={t("wt.merge.squash")}
                description={t("wt.merge.squashDesc")}
                selected={strategy === "squash"}
                onSelect={() => setStrategy("squash")}
              />
              <WizardOptionCard
                compact
                icon="branch"
                title={t("wt.merge.mergeCommit")}
                description={t("wt.merge.mergeCommitDesc")}
                selected={strategy === "merge"}
                onSelect={() => setStrategy("merge")}
              />
              <WizardOptionCard
                compact
                icon="fwd"
                title={t("wt.merge.ff")}
                description={t("wt.merge.ffDesc")}
                selected={strategy === "ff"}
                onSelect={() => setStrategy("ff")}
              />
            </WizardOptionGroup>
          </div>
        </WizardStep>
      ) : (
        <WizardStep stepKey="confirm">
          <WizardHead title={t("wt.merge.step2Head")} sub={t("wt.merge.step2Sub")} />
          {strategy !== "ff" ? (
            <label className="field">
              <span className="lbl">{t("wt.merge.message")}</span>
              <input type="text" className="input" value={message} onChange={(e) => setMessage(e.target.value)} />
            </label>
          ) : null}
          {!ws.primary ? (
            <WizardToggleList>
              <WizardToggleRow
                icon="trash"
                title={t("wt.merge.deleteSource")}
                description={t("wt.merge.deleteSourceDesc")}
                checked={deleteSource}
                onChange={setDeleteSource}
              />
              {deleteSource && ws.branch ? (
                <WizardToggleRow
                  icon="branch"
                  title={t("wt.merge.deleteBranch")}
                  description={t("wt.merge.deleteBranchDesc", { branch: ws.branch })}
                  checked={deleteBranch}
                  onChange={setDeleteBranch}
                />
              ) : null}
            </WizardToggleList>
          ) : null}
          {deleteSource && childWorktrees.length > 0 && targetWs ? (
            <div className="notice" role="status">
              <Icon name="tree" cls="sm" />
              <span>
                {t("wt.merge.childrenNotice", {
                  n: childWorktrees.length,
                  names: childWorktrees.map((c) => c.branch ?? c.name).join(", "),
                  target: targetWs.branch ?? targetWs.name,
                })}
              </span>
            </div>
          ) : null}
          <WizardFacts
            items={[
              { label: t("wt.delivery.selectTarget"), value: ws.branch ?? ws.name, mono: true },
              { label: t("wt.merge.target"), value: targetWs?.branch ?? targetWs?.name ?? "—", mono: true },
              { label: t("wt.sync.strategy"), value: strategy },
            ]}
          />
          {error ? (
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
        primaryLabel={step === 0 ? t("plans.next") : busy ? t("wt.merge.running") : t("wt.merge.run")}
        primaryArrow={step === 0}
        primaryDisabled={busy || !targetWs}
      />
    </form>
  );
}

// ── 3. Push & Create PR Dialog (.dlg.wiz) ───────────────────────────────────
export function openWorktreePushPrDialog(api: ShellApi, ws: Workspace, onDone?: () => void) {
  api.overlays.dialog((close) => <WorktreePushPrBody ws={ws} close={close} onDone={onDone} />, {
    title: api.t("wt.pr.title"),
    cls: "wiz",
  });
}

function WorktreePushPrBody({
  ws,
  close,
  onDone,
}: {
  ws: Workspace;
  close: () => void;
  onDone?: (() => void) | undefined;
}) {
  const api = useShell();
  const t = useT();
  const reports = useHostTree((s) => s.reports);
  const agents = useHostTree((s) => s.agents);
  const prState = useWorktreePrStatus(ws, { enabled: true, backgroundPoll: false });

  const latestWsReport = useMemo(() => {
    const wsAgentIds = new Set(agents.filter((a) => a.workspaceId === ws.id).map((a) => a.id));
    return [...(reports ?? [])].reverse().find((r) => wsAgentIds.has(r.agentId)) ?? null;
  }, [agents, reports, ws.id]);

  const defaultBase = prState.data?.defaultBaseBranch ?? ws.baseRef ?? "main";
  const [baseBranch, setBaseBranch] = useState(defaultBase);
  const [title, setTitle] = useState(
    (ws.branch ?? ws.name)
      .replace(/^(?:feat|fix|chore|refactor|docs)\//i, "")
      .replace(/[-_]+/g, " ")
      .trim() || ws.name,
  );
  const [body, setBody] = useState(() => (latestWsReport ? `## Summary\n\n${latestWsReport.summary}` : ""));
  const [draft, setDraft] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pushedUpstream, setPushedUpstream] = useState<string | null>(null);
  const [doneUrl, setDoneUrl] = useState<{ url: string; number: number | null; fallback: boolean } | null>(null);

  const existingPr = prState.data?.pr ?? null;
  const ghReady = prState.data?.ghStatus === "ready";

  const pushOnly = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    const res = await runCommand(
      api.host,
      "git.push",
      { workspaceId: ws.id, setUpstream: true, forceWithLease: false },
      newCommandId(),
    );
    setBusy(false);
    if (res.error) {
      setError(res.error);
      return;
    }
    const pushedBranch = res.receipt?.result?.branch ?? ws.branch ?? ws.name;
    const pushedRemote = res.receipt?.result?.remote ?? "origin";
    setPushedUpstream(`${pushedRemote}/${pushedBranch}`);
    api.overlays.toast(
      t("wt.pr.pushed", {
        branch: pushedBranch,
        remote: pushedRemote,
      }),
      { kind: "ok" },
    );
    void prState.forceRefresh();
    onDone?.();
  };

  const submitPr = async () => {
    if (busy || !title.trim()) return;
    setBusy(true);
    setError(null);
    const res = await runCommand(
      api.host,
      "git.pr.create",
      {
        workspaceId: ws.id,
        title: title.trim(),
        body,
        baseBranch: baseBranch.trim() || null,
        draft,
        pushFirst: true,
      },
      newCommandId(),
    );
    setBusy(false);
    if (res.error) {
      setError(res.error);
      return;
    }
    const prUrl = res.receipt?.result?.prUrl ?? "";
    const fallbackUrl = res.receipt?.result?.fallbackCompareUrl ?? "";
    const prNum = res.receipt?.result?.prNumber ? Number.parseInt(res.receipt.result.prNumber, 10) : null;
    void prState.forceRefresh();
    onDone?.();
    if (prUrl) {
      setDoneUrl({ url: prUrl, number: Number.isFinite(prNum) ? prNum : null, fallback: false });
      api.overlays.toast(t("wt.pr.created"), { kind: "ok" });
    } else if (fallbackUrl) {
      setDoneUrl({ url: fallbackUrl, number: null, fallback: true });
      api.overlays.toast(t("wt.pr.fallbackCreated"), { kind: "ok" });
    } else {
      close();
    }
  };

  if (doneUrl) {
    return (
      <WizardDone
        icon="link"
        title={doneUrl.fallback ? t("wt.pr.fallbackCreated") : t("wt.pr.created")}
        sub={doneUrl.url}
        actions={
          <>
            <button type="button" className="btn" onClick={close}>
              {t("common.close")}
            </button>
            <button type="button" className="btn primary" onClick={() => openUrl(api, doneUrl.url)}>
              <Icon name="externalLink" cls="sm" />
              <span>
                {doneUrl.fallback
                  ? t("wt.pr.openCompare")
                  : doneUrl.number
                    ? t("wt.pr.openPr", { n: doneUrl.number })
                    : t("orch.worktreeOp.openPrGeneric")}
              </span>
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
        if (existingPr?.state === "OPEN") void pushOnly();
        else void submitPr();
      }}
    >
      <WizardStep stepKey="pr">
        <WizardHead title={t("wt.pr.title")} sub={t("wt.pr.sub", { branch: ws.branch ?? ws.name })} />

        {existingPr && existingPr.state === "OPEN" ? (
          <div className="notice ok" role="status">
            <Icon name="link" cls="sm" />
            <span className="grow">
              {t("wt.pr.existingOpen", { n: existingPr.number, base: existingPr.baseRefName || defaultBase })}
            </span>
            <button type="button" className="btn xs primary" onClick={() => openUrl(api, existingPr.url)}>
              <Icon name="externalLink" cls="xs" />
              <span>{t("wt.pr.openPr", { n: existingPr.number })}</span>
            </button>
          </div>
        ) : null}

        {prState.data && !ghReady && (!existingPr || existingPr.state !== "OPEN") ? (
          <div className="notice" role="status">
            <Icon name="info" cls="sm" />
            <span>
              {t("wt.pr.ghUnavailable", {
                status:
                  prState.data.ghStatus === "not_authenticated" ? t("nativeCli.login") : t("nativeCli.status.missing"),
              })}
            </span>
            <button type="button" className="btn xs" onClick={() => openUrl(api, nativeCliLinks.gh)}>
              {t("nativeCli.gh")} <Icon name="externalLink" cls="xs" />
            </button>
          </div>
        ) : null}

        {!existingPr || existingPr.state !== "OPEN" ? (
          <>
            <label className="field">
              <span className="lbl">{t("wt.pr.baseBranch")}</span>
              <input
                type="text"
                className="input mono"
                value={baseBranch}
                onChange={(e) => setBaseBranch(e.target.value)}
              />
            </label>
            <label className="field">
              <span className="lbl">{t("wt.pr.prTitle")}</span>
              <input type="text" className="input" required value={title} onChange={(e) => setTitle(e.target.value)} />
            </label>
            <label className="field">
              <span className="lbl">{t("wt.pr.prBody")}</span>
              <textarea className="input" rows={4} value={body} onChange={(e) => setBody(e.target.value)} />
            </label>
            {ghReady ? (
              <WizardToggleList>
                <WizardToggleRow
                  icon="edit"
                  title={t("wt.pr.draft")}
                  description={t("wt.pr.draftDesc")}
                  checked={draft}
                  onChange={setDraft}
                />
              </WizardToggleList>
            ) : null}
          </>
        ) : null}

        <WizardFacts
          items={[
            { label: t("wt.wizard.branch"), value: ws.branch ?? "HEAD", mono: true },
            {
              label: t("wt.pr.upstream"),
              value: prState.data?.upstream
                ? `${prState.data.upstream} (+${prState.data.upstreamAhead ?? 0} / -${prState.data.upstreamBehind ?? 0})`
                : pushedUpstream
                  ? `${pushedUpstream} (+0 / -0)`
                  : t("wt.pr.notPushed"),
              mono: true,
            },
          ]}
        />

        {error ? (
          <div className="notice err" role="alert">
            <Icon name="info" cls="sm" />
            <span>{error}</span>
          </div>
        ) : null}
      </WizardStep>
      <WizardFooter
        onCancel={close}
        cancelDisabled={busy}
        left={
          !existingPr || existingPr.state !== "OPEN" ? (
            <button type="button" className="btn" disabled={busy} onClick={() => void pushOnly()}>
              <Icon name="arrowUp" cls="xs" />
              <span>{t("wt.pr.pushOnly")}</span>
            </button>
          ) : null
        }
        primaryLabel={
          existingPr?.state === "OPEN"
            ? busy
              ? t("wt.pr.pushing")
              : t("wt.pr.pushOnly")
            : busy
              ? t("wt.pr.creating")
              : t("wt.pr.create")
        }
        primaryDisabled={busy || (!existingPr && !title.trim())}
      />
    </form>
  );
}
