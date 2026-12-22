// Guided `.dlg.wiz` wizards for Worktree Transfer (`worktree.transfer`) and manual Agent Delegation (`agent.delegate`).
import "./creation-dialogs.css";
import {
  type Agent,
  type ExecutorId,
  type PermissionMode,
  type ProfilePackage,
  unscopeIdentifier,
  type Workspace,
} from "@ramulus/core";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { runCommand, useHostStore, useHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { ExecMark, Icon } from "../icons.tsx";
import { confirmLaunchFullAccess, permissionHostKey } from "../model/host-permission-settings.ts";
import { useHostResource } from "../model/use-host-resource.ts";
import type { ShellApi } from "../shell/api.ts";
import { useShell } from "../shell/context.ts";
import { WorkspaceAvatar } from "../ui/EntityAvatar.tsx";
import {
  WizardFooter,
  WizardHead,
  WizardOptionCard,
  WizardOptionGroup,
  WizardStep,
  WizardToggleList,
  WizardToggleRow,
} from "../ui/Wizard.tsx";
import { agentKey } from "./keys.ts";
import { findWorktreeFamily } from "./model/file-navigation.ts";

const PERMISSION_MODES: readonly PermissionMode[] = ["read-only", "ask", "auto", "full"];
const PERMISSION_RANK: Record<PermissionMode, number> = {
  "read-only": 0,
  ask: 1,
  auto: 2,
  full: 3,
};

function slugifySuggestion(raw: string): string {
  const clean = raw
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return clean ? `feat/${clean}` : `feat/wt-${Date.now().toString(36).slice(-4)}`;
}

function WorktreeTransferModal({
  sourceAgent,
  initialCarry,
  fromPaneId,
  close,
}: {
  sourceAgent: Agent;
  initialCarry?: "none" | "copy" | "move" | undefined;
  fromPaneId?: string | undefined;
  close: () => void;
}) {
  const api = useShell();
  const t = useT();
  const workspaces = useHostTree((s) => s.workspaces);
  const changesByWs = useHostTree((s) => s.changesByWorkspace);

  const sourceWs = workspaces.find((w) => w.id === sourceAgent.workspaceId) ?? null;
  const family = useMemo(
    () => (sourceWs ? findWorktreeFamily(sourceWs, workspaces).filter((w) => !w.archived && !w.unavailable) : []),
    [sourceWs, workspaces],
  );
  const existingSiblings = useMemo(
    () => family.filter((w) => w.id !== sourceAgent.workspaceId),
    [family, sourceAgent.workspaceId],
  );

  const changesEntry = changesByWs[sourceAgent.workspaceId];
  const dirtyCount = changesEntry?.data?.files.length ?? 0;

  const [targetKind, setTargetKind] = useState<"new" | "existing">("new");
  const [targetWsId, setTargetWsId] = useState<string>(existingSiblings[0]?.id ?? "");
  const [branch, setBranch] = useState<string>(() => slugifySuggestion(sourceAgent.title));
  const [baseRef, setBaseRef] = useState<string>(sourceWs?.branch ?? "");
  const carryTouchedRef = useRef(Boolean(initialCarry));
  const [dirtyCheckDone, setDirtyCheckDone] = useState<boolean>(() =>
    Boolean(initialCarry || !api.host.loadWorkspaceChanges || changesEntry?.data !== undefined),
  );
  const [carryChanges, setCarryChanges] = useState<"none" | "copy" | "move">(
    initialCarry ?? (dirtyCount > 0 ? "move" : "none"),
  );
  const [forkMode, setForkMode] = useState<"auto" | "context_carry">("auto");
  const [initialPrompt, setInitialPrompt] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Ensure working-tree dirty state resolves before auto-selecting "move" or submitting,
  // preventing an async flip from "none" to "move" right as the user clicks submit.
  useEffect(() => {
    let alive = true;
    const loader = api.host.loadWorkspaceChanges;
    if (!loader) {
      setDirtyCheckDone(true);
      return;
    }
    void Promise.resolve(loader(sourceAgent.workspaceId, { force: true, silent: true }))
      .catch(() => {})
      .finally(() => {
        if (alive) setDirtyCheckDone(true);
      });
    return () => {
      alive = false;
    };
  }, [api.host, sourceAgent.workspaceId]);

  useEffect(() => {
    if (dirtyCheckDone && !busy && !carryTouchedRef.current && dirtyCount > 0) {
      setCarryChanges("move");
    }
  }, [busy, dirtyCheckDone, dirtyCount]);

  const waitingForDirtyCheck = targetKind === "new" && !dirtyCheckDone;
  const canSubmit =
    !busy &&
    !waitingForDirtyCheck &&
    (targetKind === "new" ? Boolean(sourceWs?.git && branch.trim().length > 0) : Boolean(targetWsId));

  const submit = async () => {
    if (!canSubmit) return;
    setBusy(true);
    setError(null);
    const res = await runCommand(api.host, "worktree.transfer", {
      sourceAgentId: sourceAgent.id,
      targetWorkspaceId: targetKind === "existing" ? targetWsId : null,
      createWorktree:
        targetKind === "new"
          ? {
              sourceWorkspaceId: sourceAgent.workspaceId,
              branch: branch.trim(),
              createBranch: true,
              baseRef: baseRef.trim() || null,
              carryChanges,
              includeUntracked: true,
              runBootstrap: true,
            }
          : null,
      mode: forkMode,
      ...(initialPrompt.trim() ? { initialPrompt: initialPrompt.trim() } : {}),
    });
    setBusy(false);
    if (res.error) {
      setError(res.error);
      return;
    }
    const newAgentId = res.receipt?.result?.agentId;
    const outBranch = res.receipt?.result?.branch ?? (targetKind === "new" ? branch.trim() : "");
    const warn = res.receipt?.result?.sourceCleanupWarning;
    api.overlays.toast(
      warn
        ? `${t("wt.transfer.doneToast", { branch: outBranch || "Worktree" })} · ${warn}`
        : t("wt.transfer.doneToast", { branch: outBranch || "Worktree" }),
      { kind: warn ? "info" : "ok" },
    );
    close();
    if (newAgentId) {
      api.openTab(agentKey(newAgentId), {
        dest: "workbench",
        beside: fromPaneId ? { paneId: fromPaneId } : true,
      });
    }
  };

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <WizardHead title={t("wt.transfer.title")} sub={t("wt.transfer.sub")} />

      <WizardStep stepKey="transfer">
        {existingSiblings.length > 0 ? (
          <WizardOptionGroup label={t("orch.delegateWiz.target")} layout="grid">
            <WizardOptionCard
              icon="branch"
              title={t("wt.transfer.modeNew")}
              description={t("wt.transfer.modeNewDesc", { source: sourceWs?.branch || sourceWs?.name || "HEAD" })}
              selected={targetKind === "new"}
              onSelect={() => setTargetKind("new")}
            />
            <WizardOptionCard
              icon="folder"
              title={t("wt.transfer.modeExisting")}
              description={t("wt.transfer.modeExistingDesc", { n: existingSiblings.length })}
              selected={targetKind === "existing"}
              onSelect={() => setTargetKind("existing")}
            />
          </WizardOptionGroup>
        ) : null}

        {targetKind === "new" ? (
          <>
            <div className="wiz-field-grid">
              <label className="wiz-field">
                <span className="wiz-field-lbl">{t("wt.transfer.branch")}</span>
                <input
                  type="text"
                  className="input mono"
                  value={branch}
                  placeholder={t("wt.transfer.branchPlaceholder")}
                  onChange={(e) => setBranch(e.currentTarget.value)}
                />
              </label>
              <label className="wiz-field">
                <span className="wiz-field-lbl">{t("wt.transfer.baseRef")}</span>
                <input
                  type="text"
                  className="input mono"
                  value={baseRef}
                  placeholder={sourceWs?.branch || "HEAD"}
                  onChange={(e) => setBaseRef(e.currentTarget.value)}
                />
              </label>
            </div>

            {waitingForDirtyCheck ? (
              <div className="help" role="status">
                {t("wt.transfer.checkingDirty")}
              </div>
            ) : dirtyCount > 0 ? (
              <WizardOptionGroup label={t("wt.transfer.carry", { n: dirtyCount })} layout="grid">
                <WizardOptionCard
                  icon="check"
                  title={t("wt.transfer.carryClean")}
                  description={t("wt.transfer.carryCleanDesc")}
                  selected={carryChanges === "none"}
                  onSelect={() => {
                    carryTouchedRef.current = true;
                    setCarryChanges("none");
                  }}
                />
                <WizardOptionCard
                  icon="copy"
                  title={t("wt.transfer.carryCopy")}
                  description={t("wt.transfer.carryCopyDesc")}
                  selected={carryChanges === "copy"}
                  onSelect={() => {
                    carryTouchedRef.current = true;
                    setCarryChanges("copy");
                  }}
                />
                <WizardOptionCard
                  icon="fwd"
                  title={t("wt.transfer.carryMove")}
                  description={t("wt.transfer.carryMoveDesc")}
                  selected={carryChanges === "move"}
                  onSelect={() => {
                    carryTouchedRef.current = true;
                    setCarryChanges("move");
                  }}
                />
              </WizardOptionGroup>
            ) : null}
          </>
        ) : (
          <WizardOptionGroup label={t("wt.transfer.modeExisting")} layout="grid">
            {existingSiblings.map((sib) => (
              <WizardOptionCard
                key={sib.id}
                leading={<WorkspaceAvatar workspace={sib} size="sm" worktreeBadge />}
                title={sib.branch || sib.name}
                description={sib.name !== sib.branch ? sib.name : undefined}
                selected={targetWsId === sib.id}
                onSelect={() => setTargetWsId(sib.id)}
              />
            ))}
          </WizardOptionGroup>
        )}

        <WizardOptionGroup label={t("wt.transfer.context")} layout="grid">
          <WizardOptionCard
            icon="sparkles"
            title={t("wt.transfer.modeAuto")}
            description={t("wt.transfer.modeAutoDesc")}
            selected={forkMode === "auto"}
            onSelect={() => setForkMode("auto")}
          />
          <WizardOptionCard
            icon="context"
            title={t("wt.transfer.modeCarry")}
            description={t("wt.transfer.modeCarryDesc")}
            selected={forkMode === "context_carry"}
            onSelect={() => setForkMode("context_carry")}
          />
        </WizardOptionGroup>

        <label className="wiz-field">
          <span className="wiz-field-lbl">{t("wt.transfer.prompt")}</span>
          <textarea
            className="input"
            rows={2}
            value={initialPrompt}
            placeholder={t("wt.transfer.promptPlaceholder")}
            onChange={(e) => setInitialPrompt(e.currentTarget.value)}
          />
        </label>

        {error ? (
          <div className="wiz-err" role="alert">
            <Icon name="info" cls="sm" />
            <span>{error}</span>
          </div>
        ) : null}
      </WizardStep>

      <WizardFooter
        onCancel={close}
        primaryLabel={busy ? t("wt.transfer.working") : t("wt.transfer.submit")}
        primaryArrow={!busy}
        primaryDisabled={!canSubmit}
      />
    </form>
  );
}

function DelegateAgentModal({
  sourceAgent,
  fromPaneId,
  close,
}: {
  sourceAgent: Agent;
  fromPaneId?: string | undefined;
  close: () => void;
}) {
  const api = useShell();
  const hostStore = useHostStore();
  const t = useT();
  const workspaces = useHostTree((s) => s.workspaces);
  const library = useHostTree((s) => s.library);
  const host = useHostTree((s) => s.host);
  const hostExecutors = useHostTree((s) => s.executors);
  const basePeers = useHostTree((s) => s.peerHosts);
  const sourceHost = api.host.directory?.sourceForWorkspace(sourceAgent.workspaceId);
  const sourceHostKey = sourceHost?.key;
  const peers = (sourceHostKey ? api.host.directory?.hostState?.(sourceHostKey)?.peerHosts : undefined) ?? basePeers;

  const listProfilesFn = hostStore.client.listProfiles;
  const profilesRes = useHostResource<ProfilePackage[]>(
    hostStore,
    listProfilesFn ? "library:profiles" : null,
    (signal) => (listProfilesFn ? listProfilesFn.call(hostStore.client, signal) : Promise.resolve([])),
    { staleTimeMs: 60_000, tags: ["library:profiles"], enabled: Boolean(listProfilesFn) },
  );

  const sourceWs = workspaces.find((w) => w.id === sourceAgent.workspaceId) ?? null;
  const enabledPeers = useMemo(
    () => (peers ?? []).filter((p) => p.enabled && (!p.paired || p.delegationWorkspaceIds?.length)),
    [peers],
  );
  const localHostId = sourceWs?.hostId ?? host?.id ?? "";
  const localHostLabel = sourceHost?.name || host?.name || t("host.localService");
  const [targetHostId, setTargetHostId] = useState<string>(localHostId);
  const [recommending, setRecommending] = useState(false);
  const [recommendationNote, setRecommendationNote] = useState<string | null>(null);
  const isRemoteHostTarget = Boolean(targetHostId && localHostId && targetHostId !== localHostId);

  const workspacesForHost = useCallback(
    (nextHostId: string): Workspace[] => {
      if (!sourceWs) return [];
      const remote = Boolean(nextHostId && localHostId && nextHostId !== localHostId);
      if (remote) {
        const peer = enabledPeers.find((p) => p.hostId === nextHostId);
        const allowedSet = peer?.delegationWorkspaceIds?.length ? new Set(peer.delegationWorkspaceIds) : null;
        return workspaces.filter(
          (w) =>
            !w.archived &&
            !w.unavailable &&
            w.hostId === nextHostId &&
            (!allowedSet || allowedSet.has(unscopeIdentifier(w.id))),
        );
      }
      return workspaces.filter(
        (w) =>
          !w.archived &&
          !w.unavailable &&
          w.hostId === sourceWs.hostId &&
          (w.projectId === sourceWs.projectId || (sourceWs.git?.repoKey && w.git?.repoKey === sourceWs.git.repoKey)),
      );
    },
    [enabledPeers, localHostId, sourceWs, workspaces],
  );

  const candidates = useMemo(() => workspacesForHost(targetHostId), [targetHostId, workspacesForHost]);

  const profiles = useMemo(() => {
    const byName = new Map<string, { name: string; desc?: string }>();
    for (const builtin of profilesRes.data ?? []) {
      byName.set(builtin.name, {
        name: builtin.name,
        ...(builtin.description ? { desc: builtin.description } : {}),
      });
    }
    for (const e of library) {
      if (!e.disabled && e.resource.kind === "profile") {
        byName.set(e.resource.name, {
          name: e.resource.name,
          ...("description" in e.resource && typeof e.resource.description === "string" && e.resource.description
            ? { desc: e.resource.description }
            : {}),
        });
      }
    }
    return [...byName.values()];
  }, [library, profilesRes.data]);

  const [targetWsId, setTargetWsId] = useState(sourceAgent.workspaceId);
  const [wsFilter, setWsFilter] = useState("");
  const [profileFilter, setProfileFilter] = useState("");
  const [createWt, setCreateWt] = useState(false);
  const [branch, setBranch] = useState(() => slugifySuggestion("task"));
  const [profile, setProfile] = useState<string>("");
  const [executorId, setExecutorId] = useState<string>("");
  const [permissionMode, setPermissionMode] = useState<PermissionMode>();
  const [title, setTitle] = useState("");
  const [objective, setObjective] = useState("");
  const [gate, setGate] = useState<"auto" | "human">("auto");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const selectedWs =
    candidates.find((w) => w.id === targetWsId) ?? candidates[0] ?? (isRemoteHostTarget ? null : sourceWs);
  const effectiveTargetWsId = selectedWs?.id ?? "";
  const rawTargetWsId =
    isRemoteHostTarget && effectiveTargetWsId ? unscopeIdentifier(effectiveTargetWsId) : effectiveTargetWsId;
  const canCreateWt = Boolean(selectedWs?.git);
  const noRemoteWorkspaces = isRemoteHostTarget && candidates.length === 0;

  const readyExecutors = useMemo(() => {
    const raw =
      (effectiveTargetWsId ? api.host.executorsForWorkspace?.(effectiveTargetWsId) : undefined) ??
      api.host.executorsForWorkspace?.(sourceAgent.workspaceId) ??
      hostExecutors;
    return raw.filter(
      (e) =>
        e.id !== "builtin" &&
        e.id !== "builtin-agent" &&
        (e.readiness.status === "ready" || e.readiness.status === "partial"),
    );
  }, [api.host, effectiveTargetWsId, hostExecutors, sourceAgent.workspaceId]);

  const allowedPermissionModes = useMemo(() => {
    const parentRank = PERMISSION_RANK[sourceAgent.permissionMode] ?? PERMISSION_RANK.auto;
    return PERMISSION_MODES.filter((mode) => PERMISSION_RANK[mode] <= parentRank);
  }, [sourceAgent.permissionMode]);

  const filteredCandidates = useMemo(() => {
    const q = wsFilter.trim().toLowerCase();
    if (!q) return candidates;
    return candidates.filter((w) => `${w.name} ${w.branch ?? ""} ${w.path}`.toLowerCase().includes(q));
  }, [candidates, wsFilter]);

  const filteredProfiles = useMemo(() => {
    const q = profileFilter.trim().toLowerCase();
    if (!q) return profiles;
    return profiles.filter((p) => `${p.name} ${p.desc ?? ""}`.toLowerCase().includes(q));
  }, [profileFilter, profiles]);

  const canSubmit =
    !busy &&
    !noRemoteWorkspaces &&
    Boolean(rawTargetWsId) &&
    objective.trim().length > 0 &&
    (!createWt || !canCreateWt || branch.trim().length > 0);

  const autoPickBestHost = async () => {
    if (recommending || !api.host.client.schedulingRecommend) return;
    setRecommending(true);
    setRecommendationNote(null);
    try {
      const rec = await api.host.client.schedulingRecommend({
        executor: (executorId || sourceAgent.executor) as ExecutorId,
        workspaceId: sourceAgent.workspaceId,
        allowedPeerHostIds: enabledPeers.map((p) => p.hostId),
      });
      setTargetHostId(rec.hostId);
      const nextCandidates = workspacesForHost(rec.hostId);
      setTargetWsId(nextCandidates[0]?.id ?? "");
      setRecommendationNote(
        t("orch.crossHost.recommendedHost", {
          host: rec.hostName,
          reason: rec.reasons.slice(0, 2).join(", ") || "ready",
        }),
      );
    } catch {
      setRecommendationNote(t("orch.crossHost.noRecommendation"));
    } finally {
      setRecommending(false);
    }
  };

  const submit = async () => {
    if (!canSubmit) return;
    setBusy(true);
    setError(null);
    if (
      permissionMode === "full" &&
      !(await confirmLaunchFullAccess(
        api,
        t,
        permissionHostKey(api.host, { workspaceId: effectiveTargetWsId }),
        createWt && canCreateWt ? null : unscopeIdentifier(effectiveTargetWsId),
      ))
    ) {
      setBusy(false);
      return;
    }
    const effectiveTitle = title.trim() || objective.trim().slice(0, 72);
    const res = await runCommand(api.host, "agent.delegate", {
      fromAgentId: sourceAgent.id,
      ...(isRemoteHostTarget ? { targetHostId } : {}),
      targetWorkspaceId: rawTargetWsId,
      ...(createWt && canCreateWt
        ? {
            createWorktree: {
              sourceWorkspaceId: rawTargetWsId,
              branch: branch.trim(),
              createBranch: true,
              baseRef: selectedWs?.branch ?? null,
              carryChanges: "none" as const,
              includeUntracked: true,
              runBootstrap: true,
            },
          }
        : {}),
      title: effectiveTitle,
      profile: profile || null,
      ...(executorId ? { executor: executorId as ExecutorId } : {}),
      model: null,
      effort: null,
      ...(permissionMode ? { permissionMode } : {}),
      dependsOn: [],
      gate,
      context: {
        objective: objective.trim(),
        background: "",
        decisions: [],
        constraints: [],
        acceptanceCriteria: [],
        refs: [],
      },
      mentions: [],
    });
    setBusy(false);
    if (res.error) {
      setError(res.error);
      return;
    }
    api.overlays.toast(t("orch.delegateWiz.doneToast", { title: effectiveTitle }), { kind: "ok" });
    close();
    const childId = res.receipt?.result?.agentId;
    if (childId) {
      api.openTab(agentKey(childId), {
        dest: "workbench",
        beside: fromPaneId ? { paneId: fromPaneId } : true,
      });
    }
  };

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <WizardHead title={t("orch.delegateWiz.title")} sub={t("orch.delegateWiz.sub")} />

      <WizardStep stepKey="delegate">
        {enabledPeers.length > 0 ? (
          <div className="field">
            <div className="wiz-field-row">
              <span className="wiz-field-lbl">{t("create.ws.hostLabel")}</span>
              {api.host.client.schedulingRecommend ? (
                <button
                  type="button"
                  className="btn xs ghost"
                  disabled={recommending}
                  onClick={() => void autoPickBestHost()}
                >
                  {recommending ? <span className="spin" /> : <Icon name="sparkles" cls="xs" />}
                  <span>{t("orch.crossHost.autoPickHost")}</span>
                </button>
              ) : null}
            </div>
            <WizardOptionGroup label={t("create.ws.hostLabel")} layout="grid">
              <WizardOptionCard
                compact
                icon="monitor"
                title={localHostLabel}
                description={t("create.ws.hostLocal")}
                selected={!isRemoteHostTarget}
                onSelect={() => {
                  setTargetHostId(localHostId);
                  setTargetWsId(sourceAgent.workspaceId);
                  setWsFilter("");
                }}
              />
              {enabledPeers.map((peer) => {
                const cap = peer.capacity;
                const desc = cap
                  ? `${t("sb.hostLoad", { active: cap.slots.hostUsed })} · ${cap.platform.os}`
                  : peer.connection === "live"
                    ? t("orch.crossHost.peerOnline")
                    : t("orch.crossHost.peerOffline");
                return (
                  <WizardOptionCard
                    key={peer.hostId}
                    compact
                    icon="server"
                    title={peer.alias || peer.name}
                    description={desc}
                    selected={targetHostId === peer.hostId}
                    onSelect={() => {
                      setTargetHostId(peer.hostId);
                      const peerCandidates = workspacesForHost(peer.hostId);
                      setTargetWsId(peerCandidates[0]?.id ?? "");
                      setWsFilter("");
                    }}
                  />
                );
              })}
            </WizardOptionGroup>
            {recommendationNote ? <span className="help">{recommendationNote}</span> : null}
          </div>
        ) : null}

        {noRemoteWorkspaces ? (
          <div className="wiz-err" role="status">
            <Icon name="info" cls="sm" />
            <span>{t("orch.delegateWiz.noRemoteWorkspaces")}</span>
          </div>
        ) : candidates.length > 1 ? (
          <div className="field">
            {candidates.length > 8 ? (
              <input
                type="search"
                className="input"
                value={wsFilter}
                placeholder={t("orch.delegateWiz.filterWorkspaces")}
                aria-label={t("orch.delegateWiz.filterWorkspaces")}
                onChange={(e) => setWsFilter(e.currentTarget.value)}
              />
            ) : null}
            <div className="wiz-scroll wiz-ws-grid-scroll">
              <WizardOptionGroup label={t("orch.delegateWiz.target")} layout="grid">
                {filteredCandidates.map((w) => (
                  <WizardOptionCard
                    key={w.id}
                    compact
                    leading={<WorkspaceAvatar workspace={w} size="sm" />}
                    title={w.branch || w.name}
                    description={w.id === sourceAgent.workspaceId ? t("draft.wt.current") : w.name}
                    selected={effectiveTargetWsId === w.id}
                    onSelect={() => setTargetWsId(w.id)}
                  />
                ))}
              </WizardOptionGroup>
            </div>
          </div>
        ) : null}

        {canCreateWt ? (
          <WizardToggleList>
            <WizardToggleRow
              icon="branch"
              title={isRemoteHostTarget ? t("orch.crossHost.remoteWorktree") : t("orch.delegateWiz.newWtToggle")}
              description={t("orch.delegateWiz.newWtDesc")}
              checked={createWt}
              onChange={setCreateWt}
            />
          </WizardToggleList>
        ) : null}

        {createWt && canCreateWt ? (
          <label className="wiz-field">
            <span className="wiz-field-lbl">{t("wt.transfer.branch")}</span>
            <input
              type="text"
              className="input mono"
              value={branch}
              placeholder={t("wt.transfer.branchPlaceholder")}
              onChange={(e) => setBranch(e.currentTarget.value)}
            />
          </label>
        ) : null}

        <label className="wiz-field">
          <span className="wiz-field-lbl">{t("orch.delegateWiz.taskTitle")}</span>
          <input
            type="text"
            className="input"
            value={title}
            placeholder={t("orch.delegateWiz.taskTitlePlaceholder")}
            onChange={(e) => setTitle(e.currentTarget.value)}
          />
        </label>

        <label className="wiz-field">
          <span className="wiz-field-lbl">{t("orch.delegateWiz.objective")}</span>
          <textarea
            className="input"
            rows={3}
            value={objective}
            placeholder={t("orch.delegateWiz.objectivePlaceholder")}
            onChange={(e) => setObjective(e.currentTarget.value)}
          />
        </label>

        {profiles.length > 0 ? (
          <div className="field">
            {profiles.length > 8 ? (
              <input
                type="search"
                className="input"
                value={profileFilter}
                placeholder={t("orch.delegateWiz.filterProfiles")}
                aria-label={t("orch.delegateWiz.filterProfiles")}
                onChange={(e) => setProfileFilter(e.currentTarget.value)}
              />
            ) : null}
            <div className="wiz-scroll wiz-ws-grid-scroll">
              <WizardOptionGroup label={t("orch.delegateWiz.profile")} layout="grid">
                {!profileFilter.trim() ? (
                  <WizardOptionCard
                    icon="agent"
                    title={t("orch.delegateWiz.profileDefault")}
                    selected={profile === ""}
                    onSelect={() => setProfile("")}
                  />
                ) : null}
                {filteredProfiles.map((p) => (
                  <WizardOptionCard
                    key={p.name}
                    icon="sparkles"
                    title={p.name}
                    description={p.desc}
                    selected={profile === p.name}
                    onSelect={() => setProfile(p.name)}
                  />
                ))}
              </WizardOptionGroup>
            </div>
          </div>
        ) : null}

        {readyExecutors.length > 0 ? (
          <WizardOptionGroup label={t("orch.delegateWiz.executor")} layout="grid">
            <WizardOptionCard
              compact
              icon="sparkles"
              title={t("orch.delegateWiz.executorAuto")}
              description={t("orch.delegateWiz.executorAutoDesc")}
              selected={executorId === ""}
              onSelect={() => setExecutorId("")}
            />
            {readyExecutors.map((ex) => (
              <WizardOptionCard
                key={ex.id}
                compact
                leading={<ExecMark executor={ex.id} />}
                title={ex.name}
                selected={executorId === ex.id}
                onSelect={() => setExecutorId(ex.id)}
              />
            ))}
          </WizardOptionGroup>
        ) : null}

        {allowedPermissionModes.length > 1 ? (
          <WizardOptionGroup label={t("orch.delegateWiz.permission")} layout="grid">
            <WizardOptionCard
              compact
              icon="sparkles"
              title={t("draft.orch.defaultShort")}
              selected={permissionMode === undefined}
              onSelect={() => setPermissionMode(undefined)}
            />
            {allowedPermissionModes.map((mode) => (
              <WizardOptionCard
                key={mode}
                compact
                icon={mode === "read-only" ? "lock" : mode === "full" ? "bolt" : "shield"}
                title={t(`perm.${mode}` as "perm.auto")}
                selected={permissionMode === mode}
                onSelect={() => setPermissionMode(mode)}
              />
            ))}
          </WizardOptionGroup>
        ) : null}

        <WizardOptionGroup label={t("orch.delegateWiz.gate")} layout="grid">
          <WizardOptionCard
            icon="play"
            title={t("orch.delegateWiz.gateAuto")}
            selected={gate === "auto"}
            onSelect={() => setGate("auto")}
          />
          <WizardOptionCard
            icon="shield"
            title={t("orch.delegateWiz.gateHuman")}
            selected={gate === "human"}
            onSelect={() => setGate("human")}
          />
        </WizardOptionGroup>

        {error ? (
          <div className="wiz-err" role="alert">
            <Icon name="info" cls="sm" />
            <span>{error}</span>
          </div>
        ) : null}
      </WizardStep>

      <WizardFooter
        onCancel={close}
        primaryLabel={t("orch.delegateWiz.submit")}
        primaryArrow={!busy}
        primaryDisabled={!canSubmit}
      />
    </form>
  );
}

export function openWorktreeTransferWizard(
  api: ShellApi,
  sourceAgent: Agent,
  opts?: { initialCarry?: "none" | "copy" | "move" | undefined; fromPaneId?: string | undefined },
) {
  api.overlays.dialog(
    (close) => (
      <WorktreeTransferModal
        sourceAgent={sourceAgent}
        initialCarry={opts?.initialCarry}
        fromPaneId={opts?.fromPaneId}
        close={close}
      />
    ),
    { title: api.t("wt.transfer.title"), cls: "wiz" },
  );
}

export function openDelegateWizard(api: ShellApi, sourceAgent: Agent, opts?: { fromPaneId?: string | undefined }) {
  api.overlays.dialog(
    (close) => <DelegateAgentModal sourceAgent={sourceAgent} fromPaneId={opts?.fromPaneId} close={close} />,
    { title: api.t("orch.delegateWiz.title"), cls: "wiz" },
  );
}
