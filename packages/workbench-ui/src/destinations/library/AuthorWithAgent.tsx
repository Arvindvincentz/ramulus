import { cacheScopeKey } from "@ramulus/client";
import { type PermissionMode, type Receipt, unscopeIdentifier } from "@ramulus/core";
import { useEffect, useRef, useState } from "react";
import { useHostStore, useHostTree } from "../../host.tsx";
import { useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import { useComposerMemory } from "../../model/host-composer-memory.ts";
import {
  confirmHostFullAccess,
  permissionHostKey,
  useHostPermissionPrefs,
} from "../../model/host-permission-settings.ts";
import { useShell } from "../../shell/context.ts";
import { resolveInitialExecutor, resolvePreferredModelConfig } from "../../state/composer-memory.ts";
import { resolvePermission } from "../../state/permissions.ts";
import { useUi } from "../../state/ui-store.ts";
import { useDialogDismiss } from "../../ui/overlays.tsx";
import { WizardFooter, WizardHead, WizardStep } from "../../ui/Wizard.tsx";
import { ExecChip } from "../../workbench/AgentPicker.tsx";
import { agentKey } from "../../workbench/keys.ts";
import { ModelChip, type ModelChipProps } from "../../workbench/ModelPicker.tsx";
import { composerGates, modelSupportsFast, resolveModel } from "../../workbench/model/composer.ts";
import { PermChip } from "../../workbench/PermPicker.tsx";
import { useDraftSubmission } from "../../workbench/use-draft-submission.ts";
import { useActiveExecutorCatalog } from "../../workbench/use-executor-catalog.ts";
import { LibraryScopeButton, useLibraryScope } from "./shared.tsx";

type AuthorKind = "skill" | "profile" | "suite";
type ModelSelection = Parameters<ModelChipProps["onPick"]>[0];

export default function AuthorWithAgent({ kind, close }: { kind: AuthorKind; close: () => void }) {
  const api = useShell();
  const t = useT();
  const scope = useLibraryScope();
  const primary = useHostTree((s) => s.host?.id);
  // The chat must run on the Host that owns this Library. Never silently fall back
  // to another workspace if the user selected one that later disappeared.
  const [hostId] = useState(scope.isGlobal ? primary : scope.workspace?.hostId);
  const available = scope.available.filter((w) => w.hostId === hostId && w.role !== "companion");
  const [workspaceId, setWorkspaceId] = useState(() => {
    if (!scope.isGlobal) return scope.scopeWorkspaceId;
    return (
      available.find((w) => w.id === scope.workspace?.id && !w.unavailable) ??
      available.find((w) => !w.unavailable) ??
      available[0]
    )?.id;
  });
  const workspace = available.find((w) => w.id === workspaceId);
  const picker = available.length ? (
    <LibraryScopeButton
      showScopeGlobal={false}
      scope={{ ...scope, available, isGlobal: false, workspace: workspace ?? null, setScope: setWorkspaceId }}
    />
  ) : null;
  if (!workspace || workspace.unavailable || (scope.isGlobal && hostId !== primary)) {
    return (
      <div className="wiz-form">
        <WizardStep stepKey="workspace">
          <p role="alert">{t("library.agents.scopeMissing")}</p>
          {picker}
        </WizardStep>
        <WizardFooter
          onCancel={close}
          primaryType="button"
          primaryLabel={t("create.addWorkspace")}
          onPrimary={() => {
            close();
            api.actions.addWorkspace();
          }}
        />
      </div>
    );
  }
  const scopeKey = api.host.scopeForResource?.(workspace.id);
  const target = JSON.stringify(["library-author", kind, scopeKey ? cacheScopeKey(scopeKey) : hostId, workspace.id]);
  return (
    <RequestForm key={target} kind={kind} workspaceId={workspace.id} target={target} close={close} picker={picker} />
  );
}

function RequestForm({
  kind,
  workspaceId,
  target,
  close,
  picker,
}: {
  kind: AuthorKind;
  workspaceId: string;
  target: string;
  close: () => void;
  picker: React.ReactNode;
}) {
  const api = useShell();
  const host = useHostStore();
  const t = useT();
  const prompt = useUi((s) => s.drafts[target] ?? "");
  const prefs = useComposerMemory(workspaceId);
  const permissionPrefs = useHostPermissionPrefs(workspaceId);
  const executors = useHostTree((s) => host.executorsForWorkspace?.(workspaceId) ?? s.executors);
  const source = useHostTree(() => host.directory?.sourceForWorkspace(workspaceId));
  const [executorId, setExecutorId] = useState<string>();
  const [modelChange, setModelChange] = useState<ModelSelection>({});
  const [permission, setPermission] = useState<PermissionMode | null>(null);
  const exec = executorId
    ? executors.find((e) => e.id === executorId)
    : resolveInitialExecutor({ prefs, executors, workspaceId }).executor;
  const catalog = useActiveExecutorCatalog(exec, true, { hydrate: true });
  const gates = composerGates(exec, { running: false });
  const config = { ...resolvePreferredModelConfig({ prefs, exec, workspaceId }), ...modelChange };
  const model = resolveModel(exec, config.model, config.effort);
  const fast = config.fast && modelSupportsFast(exec, model.model);
  const localWorkspace = unscopeIdentifier(workspaceId);
  const resolved = resolvePermission({
    prefs: permissionPrefs,
    surface: "workbench",
    workspaceId: localWorkspace,
    executor: exec,
    explicit: permission,
  });
  const [accepted, setAccepted] = useState<{ receipt: Receipt; request: string } | null>(null);
  // Reuse the composer's original-command recovery. An accepted send starts a
  // conversation. Only the Agent's verified library.add can confirm creation.
  const send = useDraftSubmission(
    target,
    (receipt) => {
      setAccepted({ receipt, request: api.ui.getState().submissions[target]?.rawDraft ?? prompt });
      return undefined;
    },
    workspaceId,
  );
  const run = useHostTree((s) =>
    accepted?.receipt.result?.runId ? s.runs.find((r) => r.id === accepted.receipt.result?.runId) : undefined,
  );
  const id = accepted?.receipt.result?.agentId ?? run?.agentId;
  const created = useHostTree((s) => id && s.agents.find((a) => a.id === id && a.workspaceId === workspaceId));
  const opened = useRef(false);
  useEffect(() => {
    if (!created || opened.current) return;
    opened.current = true;
    close();
    api.openTab(agentKey(created.id), { dest: "workbench", forceWorkspace: true });
  }, [api, close, created]);

  const pending = send.pending;
  const busy = pending?.sending || pending?.checkingReceipt;
  const locked = !!pending || !!accepted;
  useDialogDismiss(busy ? () => true : undefined);
  const blocked = !send.live
    ? t("library.offline")
    : source?.capabilities && !source.capabilities.includes("operate")
      ? t("host.readOnly")
      : !gates.send.enabled
        ? gates.send.detail || t(gates.send.reason ?? "composer.exec.missing")
        : resolved.effective === "read-only"
          ? t("library.author.readOnly")
          : !gates.permission[resolved.effective].enabled
            ? t("composer.perm.unsupported")
            : null;

  const input = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    // The lazy form can mount after the dialog has already tried to focus its first field.
    if (document.documentElement.dataset.kbdMode !== "virtual") input.current?.focus({ preventScroll: true });
  }, []);
  const submit = () => {
    if (locked || blocked || !exec || !prompt.trim()) return;
    const text = t("library.author.request", { kind, request: prompt.trim() });
    void send.submit(
      (commandId) => ({
        type: "agent.create",
        commandId,
        workspaceId,
        executor: exec.id,
        model: config.model,
        effort: config.effort,
        ...(fast ? { fast: true } : {}),
        permissionMode: resolved.effective,
        parentId: null,
        text,
        mentions: [],
      }),
      { rawDraft: prompt },
    );
  };
  const title = t(`library.author.${kind}`);
  const failed =
    run &&
    (run.status === "failed" || run.status === "cancelled" || run.status === "rejected" || run.status === "skipped");
  const resumeEditing = () => {
    if (!accepted || !failed || id) return;
    api.ui.getState().set((s) => ({ drafts: { ...s.drafts, [target]: accepted.request } }));
    setAccepted(null);
  };
  return (
    <form
      className="wiz-form lib-author"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <WizardStep stepKey="request">
        <WizardHead title={title} sub={t("library.author.hint")} />
        <fieldset disabled={locked}>
          <textarea
            ref={input}
            className="input"
            aria-label={title}
            required
            rows={4}
            maxLength={4000}
            placeholder={t(`library.author.${kind}Example`)}
            value={send.authorityChanged ? "" : (pending?.rawDraft ?? accepted?.request ?? prompt)}
            onChange={(event) => {
              const value = event.currentTarget.value;
              send.setError(null);
              api.ui.getState().set((s) => ({ drafts: { ...s.drafts, [target]: value } }));
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !event.nativeEvent.isComposing) {
                event.preventDefault();
                submit();
              }
            }}
          />
          <div className="lib-author-controls">
            {picker}
            <ExecChip
              workspaceId={workspaceId}
              executors={executors}
              exec={exec}
              execId={exec?.id ?? null}
              onPick={(next) => {
                setExecutorId(next.id);
                setModelChange({});
              }}
            />
            {exec && gates.models ? (
              <ModelChip
                exec={exec}
                workspaceId={workspaceId}
                allowNativeDefault
                modelId={config.model}
                effort={config.effort}
                fast={fast}
                loading={catalog.loading}
                onPick={(change) => setModelChange((current) => ({ ...current, ...change }))}
              />
            ) : null}
            <PermChip
              gates={gates}
              perm={resolved.effective}
              resolved={resolved}
              showMemoryActions={false}
              confirmFull={() =>
                confirmHostFullAccess(api, t, permissionHostKey(host, { workspaceId }), localWorkspace)
              }
              onPick={setPermission}
            />
          </div>
        </fieldset>
        {accepted ? (
          <p role="status">
            {failed
              ? (run.reason ?? t(`plans.status.${run.status}`))
              : run
                ? t(`plans.status.${run.status}`)
                : id || accepted.receipt.result?.runId
                  ? t("plans.status.starting")
                  : t("host.operation.unknown")}
          </p>
        ) : pending ? (
          <div className="lib-author-controls" role="status">
            <span>
              {t(
                send.authorityChanged
                  ? "err.hostResourceMissing"
                  : pending.sending
                    ? "plans.waitingReceipt"
                    : pending.checkingReceipt
                      ? "composer.checkingSend"
                      : send.unrecorded
                        ? "host.receiptNotFound"
                        : "host.operation.unknown",
              )}
            </span>
            {!busy && !send.authorityChanged ? (
              <button type="button" className="btn sm" disabled={!send.live} onClick={() => void send.submit()}>
                {t("queue.checkReceipt")}
              </button>
            ) : null}
            {!send.authorityChanged && send.unrecorded && !pending.outcomeUnknown && !busy ? (
              <button
                type="button"
                className="btn sm"
                onClick={() => {
                  send.discard();
                  input.current?.focus();
                }}
              >
                {t("common.edit")}
              </button>
            ) : null}
          </div>
        ) : blocked || send.error ? (
          <div role="alert" className="wiz-err">
            <Icon name="info" cls="xs" />
            <span>{blocked ?? send.error?.message}</span>
            {!gates.send.enabled && send.live ? (
              <button
                type="button"
                className="link-btn"
                onClick={() => {
                  close();
                  api.openSettings("agents");
                }}
              >
                {t("composer.exec.manage")}
              </button>
            ) : null}
          </div>
        ) : null}
      </WizardStep>
      <WizardFooter
        onCancel={close}
        cancelLabel={locked ? t("common.close") : t("common.cancel")}
        cancelDisabled={!!busy}
        primaryLabel={failed && !id ? t("common.edit") : locked ? undefined : t("browser.sendToAgent")}
        primaryType={failed ? "button" : "submit"}
        onPrimary={resumeEditing}
        primaryArrow
        primaryDisabled={!failed && (!!blocked || !prompt.trim())}
      />
    </form>
  );
}
