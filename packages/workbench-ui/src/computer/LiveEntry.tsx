import type { ComputerSession, Workspace } from "@ramulus/core";
import { useState } from "react";
import { computerSnapshotScope } from "../destinations/computer/store.ts";
import type { ShellApi } from "../shell/api.ts";
import { WizardFooter, WizardOptionCard, WizardOptionGroup, WizardStep } from "../ui/Wizard.tsx";
import { computerKey } from "../workbench/keys.ts";
import { computerSessionTitle } from "../workbench/model/runtime-sessions.ts";
import { type ComputerWizardProps, openComputerWizard, sameComputerTarget } from "./ComputerWizard.tsx";
import { computerSessionOwnerKey, hostCanControlComputer } from "./host-helpers.ts";
import { liveSessionsForEntry, useLivePickerFocus } from "./live-entry.ts";

type LiveEntry = Pick<ComputerWizardProps, "agentId" | "liveDraft" | "workspaceId" | "hostKey" | "paneId"> & {
  onDeviceSession?: (id: string) => void;
  beside?: boolean;
};
type Option = { id: string; title: string; info?: string; icon?: "folder" };

function LiveEntryPicker({
  api,
  title,
  options,
  select,
  close,
}: {
  api: ShellApi;
  title: string;
  options: Option[];
  select: (id: string) => void;
  close: () => void;
}) {
  const [value, setValue] = useState<string>();
  const form = useLivePickerFocus(true);
  return (
    <form
      ref={form}
      className="wiz-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (value) {
          close();
          select(value);
        }
      }}
    >
      <WizardStep stepKey="live-entry" cls="comp-live-choice">
        <div className="wiz-scroll">
          <WizardOptionGroup label={title}>
            {options.map((o) => (
              <WizardOptionCard
                key={o.id}
                selected={o.id === value}
                icon={o.icon ?? "monitor"}
                title={o.title}
                description={o.info}
                onSelect={() => setValue(o.id)}
              />
            ))}
          </WizardOptionGroup>
        </div>
      </WizardStep>
      <WizardFooter
        onCancel={close}
        cancelLabel={api.t("common.cancel")}
        primaryDisabled={!value}
        primaryLabel={api.t("wizard.next")}
      />
    </form>
  );
}

function choose(api: ShellApi, title: string, options: Option[], select: (id: string) => void) {
  api.overlays.dialog(
    (close) => <LiveEntryPicker api={api} title={title} options={options} select={select} close={close} />,
    { title, cls: "wiz" },
  );
}

/** Reuse only a session the operator could identify when the menu opened.
 * Starting, choosing and returning never grant input or turn on a microphone. */
export function openLiveEntry(api: ShellApi, entry: LiveEntry) {
  const { hostKey, workspaceId, agentId, liveDraft, paneId, onDeviceSession } = entry;
  const { host } = api;
  const state = host.getState();
  const sourceFor = (key: string) => host.getState().hostSources?.find((s) => s.key === key);
  const workspaceHost = (id: string) => (host.directory ? host.directory.sourceForWorkspace(id)?.key : "local");
  const device = hostKey ?? (workspaceId ? workspaceHost(workspaceId) : undefined);
  const initialScope = device && computerSnapshotScope(host, device);
  const lost = () => api.overlays.toast(api.t("computer.liveEntry.changed"), { kind: "err" });
  if (device && !initialScope) {
    const reason = hostCanControlComputer(sourceFor(device))
      ? "computer.dest.offlineBody"
      : "computer.dest.viewOnlyHint";
    api.overlays.toast(api.t(reason), { kind: "err" });
    return;
  }

  const sessionHost = (s: ComputerSession) => computerSessionOwnerKey(host, s);
  const match = () =>
    liveSessionsForEntry(
      host.getState().computerSessions,
      onDeviceSession && !agentId ? undefined : { workspaceId, agentId },
    ).filter((s) => (!workspaceId || s.workspaceId === workspaceId) && (!device || sessionHost(s) === device));
  const matches = match().flatMap((session) => {
    const key = sessionHost(session);
    const scope = key && computerSnapshotScope(host, key);
    return key && scope ? [{ session, key, scope }] : [];
  });
  const show = (session: ComputerSession) => {
    if (onDeviceSession) return onDeviceSession(session.id);
    const key = computerKey(session.id);
    api.openTab(key, {
      dest: "workbench",
      beside: entry.beside ? (paneId ? { paneId } : true) : false,
    });
    // The selected tab can be in a different pane. Move keyboard focus
    // with it, without opening a soft keyboard or taking focus from a user.
    requestAnimationFrame(() => {
      const active = document.activeElement;
      if (active !== document.body && !active?.hasAttribute("data-composer-add")) return;
      if (api.activeKey() !== key) return;
      const tab = document.querySelector<HTMLElement>('.pane[data-focus="true"] [role="tab"][aria-selected="true"]');
      if (tab?.dataset.key === key) tab.focus({ preventScroll: true });
    });
  };
  const enter = (id: string) => {
    const offered = matches.find((o) => o.session.id === id);
    const current = match().find((s) => s.id === id);
    if (
      !offered ||
      !current ||
      sessionHost(current) !== offered.key ||
      computerSnapshotScope(host, offered.key) !== offered.scope ||
      current.workspaceId !== offered.session.workspaceId ||
      current.agentId !== offered.session.agentId ||
      current.targetId !== offered.session.targetId ||
      !sameComputerTarget(current.target, offered.session.target)
    )
      return lost();
    show(current);
  };
  if (matches.length === 1 && matches[0]) return enter(matches[0].session.id);
  if (matches.length > 1) {
    return choose(
      api,
      api.t("computer.liveEntry.choose"),
      matches.map(({ session: s, key }) => {
        const title = computerSessionTitle(s, api.t("tab.computer"));
        const workspace = state.workspaces.find((w) => w.id === s.workspaceId);
        const details = [
          sourceFor(key)?.name ?? state.host?.name,
          workspace && state.projects.find((p) => p.id === workspace.projectId)?.name,
          workspace?.name,
          s.target.label,
          state.agents.find((a) => a.id === s.agentId)?.title,
          api.t(`computer.state.${s.state}`),
        ];
        return { id: s.id, title, info: [...new Set(details)].filter((value) => value && value !== title).join(" · ") };
      }),
      enter,
    );
  }

  const eligible = (ws: Workspace) =>
    !ws.archived && !ws.unavailable && ws.role !== "companion" && (!device || workspaceHost(ws.id) === device);

  // Live instructions must be created in the same workspace as their
  // Computer session. If the requested workspace has gone away, use the
  // Host's Personal/home workspace so Go Live can still recover in one step.
  // Do not carry an Agent binding or a workspace-scoped draft across that
  // boundary. Both belong to the unavailable workspace.
  const requestedWorkspace = workspaceId ? state.workspaces.find((ws) => ws.id === workspaceId) : undefined;
  const personalWorkspace = state.workspaces.find((ws) => ws.role === "home" && eligible(ws));
  const fallbackWorkspace = requestedWorkspace && !eligible(requestedWorkspace) ? personalWorkspace : undefined;
  const targetWorkspaceId = fallbackWorkspace?.id ?? workspaceId;
  const targetAgentId = fallbackWorkspace ? undefined : agentId;
  const targetLiveDraft = fallbackWorkspace ? undefined : liveDraft;
  const choices = state.workspaces
    .filter((ws) => (!targetWorkspaceId || ws.id === targetWorkspaceId) && eligible(ws))
    .map((ws) => {
      const key = workspaceHost(ws.id);
      return { ws, key, scope: key && (key === device ? initialScope : computerSnapshotScope(host, key)) };
    })
    .filter(({ scope }) => scope);
  const start = (id: string) => {
    const offered = choices.find((o) => o.ws.id === id);
    if (!offered?.key || !offered.scope) return lost();
    const key = offered.key;
    const isCurrent = () => {
      const now = host.getState();
      return (
        workspaceHost(id) === key &&
        computerSnapshotScope(host, key) === offered.scope &&
        now.workspaces.some((ws) => ws.id === id && eligible(ws)) &&
        (!targetAgentId ||
          now.agents.some((a) => a.id === targetAgentId && !a.archived && !a.nativeSubagent && a.workspaceId === id)) &&
        (!targetLiveDraft || targetLiveDraft.workspaceId === id)
      );
    };
    if (!isCurrent()) return lost();
    openComputerWizard(api, {
      workspaceId: id,
      liveSubMode: "act",
      isLiveEntryCurrent: isCurrent,
      hostKey: key,
      ...(targetAgentId ? { agentId: targetAgentId } : {}),
      ...(targetLiveDraft ? { liveDraft: targetLiveDraft } : {}),
      ...(paneId ? { paneId } : {}),
      onOpened: show,
    });
  };
  if (targetWorkspaceId) return start(targetWorkspaceId);
  if (choices.length === 1 && choices[0]) return start(choices[0].ws.id);
  if (!choices.length) {
    api.overlays.toast(api.t("draft.noWorkspaceBody"), { kind: "err" });
    return;
  }
  // A device has no conversation context. The last sidebar selection can
  // help order this list, but must not decide whose notes are shared.
  const preferred = api.ui.getState().ws;
  choose(
    api,
    api.t("computer.livePrefs.workspace"),
    choices
      .sort((a, b) => Number(b.ws.id === preferred) - Number(a.ws.id === preferred))
      .map(({ ws, key }) => ({
        id: ws.id,
        icon: "folder",
        title: ws.name,
        info: [
          !device && key ? sourceFor(key)?.name : null,
          state.projects.find((p) => p.id === ws.projectId)?.name,
          ws.branch ?? ws.path,
        ]
          .filter(Boolean)
          .join(" · "),
      })),
    start,
  );
}
