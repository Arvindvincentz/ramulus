import { newCommandId } from "@ramulus/client";
import {
  type NativeSyncProblem,
  type NativeSyncStatus,
  type ProjectNativeStatus,
  resolveLibraryTarget,
} from "@ramulus/core";
import { useHostStore, useHostTree } from "../../host.tsx";
import { useT } from "../../i18n.tsx";
import { ExecLogo, Icon } from "../../icons.tsx";
import { useShell } from "../../shell/context.ts";
import { WizardToggleList, WizardToggleRow } from "../../ui/Wizard.tsx";

import { EffectivePreviewModal } from "./EffectivePreview.tsx";
import { LibraryError, useLibraryMutation, useLibrarySettings } from "./shared.tsx";
import { useLibraryEntries, useTargetCatalog } from "./TargetSelection.tsx";
import { rawLibraryId, targetEligibility } from "./target-catalog.ts";
import "./instruction-protection.css";

const issueKeys = {
  shared_path: "library.protect.shared",
  modified: "library.protect.modified",
  unreadable: "library.protect.unreadable",
  backup_failed: "library.protect.backupFailed",
  write_failed: "library.protect.writeFailed",
} as const;

// Native inventory uses primary-Host IDs. Preview and navigation use directory IDs.
function useProjectWorkspace(project: ProjectNativeStatus | undefined) {
  return useHostTree(
    (state) =>
      project &&
      state.workspaces.find(
        (ws) =>
          !ws.archived &&
          ws.hostId === state.host?.id &&
          rawLibraryId(ws.id) === project.workspaceId &&
          ws.path === project.path,
      ),
  );
}

function SharedFileAssignments({
  workspaceId,
  ids,
  executors,
  status,
  close,
  changed,
}: {
  workspaceId: string;
  ids: string[];
  executors: string[];
  status: NativeSyncStatus | null | undefined;
  close: () => void;
  changed: (() => void) | undefined;
}) {
  const t = useT();
  const mutation = useLibraryMutation(workspaceId);
  const settings = useLibrarySettings();
  const entries = useLibraryEntries(workspaceId);
  const catalog = useTargetCatalog(status, workspaceId);
  const agents = executors.flatMap((id) => {
    const a = catalog.get(id);
    return a ? [a] : [];
  });
  const rows = entries.filter(
    (e) =>
      ids.includes(e.id) &&
      e.resource.kind === "instruction" &&
      !e.disabled &&
      !e.offHere &&
      (e.resource.setId ?? "default") === settings.activeInstructionSetId,
  );
  const pending = mutation.pendingKeys.size > 0;
  return (
    <>
      <LibraryError mutation={mutation} done={() => changed?.()} />
      {!mutation.live ? <div role="status">{t("library.offline")}</div> : null}
      <div className="lib-shared-rules">
        {rows.length && agents.length ? (
          rows.map((entry) => {
            const current = mutation.projected(entry);
            const rule = current.resource;
            if (rule.kind !== "instruction") return null;
            return (
              <fieldset className="lib-shared-rule" key={entry.id}>
                <legend>{rule.name}</legend>
                {rule.text ? <p dir="auto">{rule.text}</p> : null}
                <div className="lib-protect-actions">
                  {agents.map((agent) => {
                    const target = resolveLibraryTarget(current, workspaceId, agent.id);
                    const assigned = target.source === "workspace" && target.enabled;
                    const inherited = target.source === "global" && target.enabled;
                    const unavailable = targetEligibility(agent, rule, workspaceId, status);
                    const extra = rule.executorAddenda?.[agent.id];
                    return (
                      <button
                        key={agent.id}
                        className="btn sm"
                        type="button"
                        aria-label={`${agent.name} · ${rule.name}`}
                        aria-pressed={assigned}
                        aria-busy={mutation.intentsFor(entry.id)?.has(agent.id) || undefined}
                        title={unavailable ? t(unavailable) : extra || agent.name}
                        disabled={mutation.locked || inherited || (!assigned && !!unavailable)}
                        onClick={async () => {
                          await mutation.assign(
                            entry.id,
                            [{ executor: agent.id, enabled: !assigned, inherit: assigned }],
                            !!status?.supportsAssignment,
                          );
                          changed?.();
                        }}
                      >
                        <ExecLogo executor={agent.logo} />
                        {agent.name}
                        {inherited ? (
                          t("library.assignment.inherited")
                        ) : (
                          <Icon name={assigned ? "check" : "plus"} cls="xs" />
                        )}
                      </button>
                    );
                  })}
                </div>
              </fieldset>
            );
          })
        ) : (
          <p className="empty-note">{t("library.assignment.empty")}</p>
        )}
      </div>
      <div className="lib-ac-footer">
        <span role="status">{pending ? t("file.saving") : ""}</span>
        <button className="btn sm primary" disabled={pending} type="button" onClick={close}>
          {t("library.wysiwyg.selectDone")}
        </button>
      </div>
    </>
  );
}

export function InstructionConflict({
  problem,
  status,
  disabled,
  onResolve,
  onRetry,
  onEdit,
  onChanged,
}: {
  problem: NativeSyncProblem;
  status: NativeSyncStatus | null | undefined;
  disabled: boolean;
  onResolve: (action: "keep_mine" | "use_ramulus") => void;
  onRetry: () => void;
  onEdit: () => void;
  onChanged?: () => void;
}) {
  const t = useT();
  const host = useHostStore();
  const api = useShell();
  const project = status?.projects.find((p) => p.workspaceId === problem.workspaceId);
  const workspace = useProjectWorkspace(project);
  const catalog = useTargetCatalog(status, workspace?.id);
  const entries = useLibraryEntries(workspace?.id ?? null);
  const settings = useLibrarySettings();
  const issue = problem.instructionIssue;
  if (!issue || !problem.workspaceId) return null;
  const ids = [...new Set([problem.executor, ...(problem.affectedExecutors ?? [])])];
  const agents = ids.flatMap((id) => {
    const a = catalog.get(id);
    return a ? [a] : [];
  });
  const normalize = (path: string) => path.replaceAll("\\", "/");
  const prefix = project ? `${normalize(project.path).replace(/\/$/, "")}/` : "";
  const relative =
    prefix && normalize(problem.path).startsWith(prefix) ? normalize(problem.path).slice(prefix.length) : null;
  const canResolve = issue === "modified" || issue === "shared_path";
  const canWrite = !!workspace && !workspace.unavailable && !!host.client.libraryNativeSyncResolve;
  function stillHere() {
    return workspace && host.getState().host?.id === workspace.hostId;
  }
  function editAssignments() {
    if (!workspace || !stillHere()) return;
    const affected = entries.filter((e) => {
      if (
        e.disabled ||
        e.offHere ||
        e.resource.kind !== "instruction" ||
        (e.resource.setId ?? "default") !== settings.activeInstructionSetId
      )
        return false;
      return agents.some((agent) => resolveLibraryTarget(e, workspace.id, agent.id).source === "workspace");
    });
    if (affected.length) {
      api.overlays.dialog(
        (close) => (
          <SharedFileAssignments
            ids={affected.map((e) => e.id)}
            workspaceId={workspace.id}
            executors={ids}
            status={status}
            close={close}
            changed={onChanged}
          />
        ),
        {
          title: t("library.protect.edit"),
          sub: [workspace.name, problem.name].join(" · "),
          cls: "lib-ac-dialog lib-shared-dialog",
        },
      );
      return;
    }
    api.ui.getState().set((state) => ({
      filter: {
        ...state.filter,
        "library:sec": "instructions",
        "library:scope": workspace.id,
        "library:workspace": workspace.id,
        "library:agentFilter": "",
      },
    }));
    onEdit();
  }
  async function confirm(action: "keep_mine" | "use_ramulus") {
    if (!canWrite || !canResolve || (action === "use_ramulus" && issue !== "modified")) return;
    const use = action === "use_ramulus";
    const label = t(use ? "library.nativeSync.useRamulus" : "library.nativeSync.keepMine");
    if (
      (await api.overlays.confirm({
        title: label,
        ok: label,
        danger: use,
        body: (
          <>
            <p>{t(use ? "library.protect.overwrite" : "library.protect.keep")}</p>
            <code className="lib-protect-path">{problem.path}</code>
            <p>{agents.map((a) => a.name).join(", ")}</p>
          </>
        ),
      })) &&
      stillHere()
    )
      onResolve(action);
  }
  return (
    <section className="lib-protect">
      <div className="lib-protect-lead">
        <Icon name="info" cls="sm" />
        <strong>{project?.name ?? problem.workspaceId}</strong>
        {agents.map((a) => (
          <span key={a.id} className="lib-protect-agent">
            <ExecLogo executor={a.logo} />
            {a.name}
          </span>
        ))}
      </div>
      <code className="lib-protect-path" title={problem.path}>
        {relative ?? problem.path}
      </code>
      <p>{t(issueKeys[issue])}</p>
      <div className="lib-protect-actions">
        {workspace && relative && agents.length && host.client.libraryEffective ? (
          <button
            className="btn sm"
            type="button"
            disabled={disabled || !!workspace.unavailable}
            onClick={() =>
              api.overlays.dialog(
                () => (
                  <EffectivePreviewModal
                    workspaceId={workspace.id}
                    focusedExecutor={agents[0]?.id}
                    nativeStatus={status}
                    initialSection={JSON.stringify(["native_file", relative])}
                    conflict={problem}
                  />
                ),
                { title: t("library.instr.previewEffective"), cls: "wide library-editor-dialog lib-preview-dialog" },
              )
            }
          >
            <Icon name="read" cls="xs" />
            {t("library.instr.previewEffective")}
          </button>
        ) : null}
        {issue === "shared_path" && workspace ? (
          <button
            type="button"
            className="btn sm primary"
            disabled={disabled || !!workspace.unavailable}
            onClick={editAssignments}
          >
            {t("library.protect.edit")}
          </button>
        ) : null}
        {canResolve && canWrite ? (
          <button type="button" className="btn sm" disabled={disabled} onClick={() => void confirm("keep_mine")}>
            {t("library.nativeSync.keepMine")}
          </button>
        ) : null}
        {issue === "modified" && canWrite ? (
          <button type="button" className="btn sm" disabled={disabled} onClick={() => void confirm("use_ramulus")}>
            {t("library.nativeSync.useRamulus")}
          </button>
        ) : null}
        {!canResolve && host.client.libraryNativeSyncRun ? (
          <button
            type="button"
            className="btn sm"
            disabled={disabled || !workspace}
            onClick={() => {
              if (stillHere()) onRetry();
            }}
          >
            <Icon name="reload" cls="xs" />
            {t("common.retry")}
          </button>
        ) : null}
      </div>
    </section>
  );
}

export function ProjectWriteScope({ project, changed }: { project: ProjectNativeStatus; changed: () => void }) {
  const host = useHostStore();
  const api = useShell();
  const t = useT();
  const workspace = useProjectWorkspace(project);
  const settings = useLibrarySettings();
  const mutation = useLibraryMutation(null);
  const { workspaceId } = project;
  const optedIn = settings.nativeSync.followWorktrees?.includes(workspaceId) ?? false;
  const siblings = project.worktreeSiblings.filter((w) => !w.workspaceId);
  const local = settings.nativeSync.localInstructionFiles?.filter((f) => f.workspaceId === workspaceId) ?? [];
  if (!workspace || (!siblings.length && !optedIn && !local.length)) return null;
  const paths = (
    <ul className="lib-protect-paths">
      {siblings.map((w) => (
        <li key={w.path}>
          {w.branch ? <b>{w.branch}</b> : null}
          <code>{w.path}</code>
        </li>
      ))}
    </ul>
  );

  const update = async (choice: { follow: boolean } | { file: string }) => {
    const follow = "follow" in choice;
    const title = t(
      follow ? (choice.follow ? "library.protect.follow" : "library.protect.stopFollowing") : "library.protect.resume",
    );
    const ok = await api.overlays.confirm({
      title,
      ok: title,
      body: follow ? (
        <>
          <p>{t("library.protect.followHint")}</p>
          <strong>{project.name}</strong>
          {paths}
        </>
      ) : (
        <>
          <p>{t("library.protect.resumeHint")}</p>
          <strong>{project.name}</strong>
          <code className="lib-protect-path">{choice.file}</code>
        </>
      ),
    });
    if (!ok || host.getState().host?.id !== workspace.hostId) return;
    const latest = host.getState().librarySettings ?? settings;
    const ns = latest.nativeSync;
    const patch = follow
      ? {
          followWorktrees: choice.follow
            ? [...new Set([...(ns.followWorktrees ?? []), workspaceId])]
            : (ns.followWorktrees ?? []).filter((id) => id !== workspaceId),
        }
      : {
          localInstructionFiles: (ns.localInstructionFiles ?? []).filter(
            (f) => f.workspaceId !== workspaceId || f.file !== choice.file,
          ),
        };
    if (
      await mutation.perform({
        type: "library.settings.update",
        commandId: newCommandId(),
        settings: { ...latest, nativeSync: { ...ns, ...patch } },
      })
    ) {
      changed();
    }
  };
  const disabled = !!workspace.unavailable || mutation.locked;
  const paused = !settings.nativeSync.enabled || !settings.nativeSync.projectSync;
  return (
    <div className="lib-protect-scope">
      {siblings.length || optedIn ? (
        <WizardToggleList>
          <WizardToggleRow
            icon="branch"
            title={t("library.protect.follow")}
            checked={optedIn}
            disabled={disabled || (!optedIn && paused)}
            badge={!optedIn ? t("library.protect.onlyHere") : undefined}
            description={t("library.protect.followHint")}
            onChange={(follow) => void update({ follow })}
          />
        </WizardToggleList>
      ) : null}
      {siblings.length ? paths : null}
      {paused ? <span className="dim">{t("library.assets.syncOff")}</span> : null}
      {local.map(({ file }) => (
        <div className="lib-protect-local" key={file}>
          <span>{t("library.protect.local")}</span>
          <code>{file}</code>
          <button className="btn sm" type="button" disabled={disabled || paused} onClick={() => void update({ file })}>
            {t("library.protect.resume")}
          </button>
        </div>
      ))}
      <LibraryError mutation={mutation} done={changed} />
    </div>
  );
}
