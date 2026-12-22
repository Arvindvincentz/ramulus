import type { HostStore } from "@ramulus/client";
import { type Agent, applyPermissionPreset, type ItemOf, permissionModeAvailable } from "@ramulus/core";
import { formatUserError } from "../errors.ts";
import { runCommand } from "../host.tsx";
import {
  permissionHostKey,
  readPermissionSettings,
  saveHostPermissionPrefs,
} from "../model/host-permission-settings.ts";
import type { ShellApi } from "../shell/api.ts";

export function canEnableFullAutopilot(host: HostStore, workspaceId: string) {
  const settings = readPermissionSettings(host.getState(), permissionHostKey(host, { workspaceId }));
  return Boolean(host.client.updatePermissionSettings && settings && (settings.writeScope ?? "host") === "host");
}

function eligible(agent: Agent) {
  return !agent.archived && !agent.nativeSubagent && !agent.scopeFence && agent.permissionMode !== "full";
}

/** Freeze the confirmed scope. A new chat or a newly connected Host must never join a running batch. */
function targets(host: HostStore, source: Agent) {
  const { workspaces, agents, executors } = host.getState();
  const owner = workspaces.find((ws) => ws.id === source.workspaceId);
  if (!owner) return [];
  const key = permissionHostKey(host, source);
  const ids = new Set(
    workspaces
      .filter(
        (ws) => !ws.archived && ws.hostId === owner.hostId && permissionHostKey(host, { workspaceId: ws.id }) === key,
      )
      .map((ws) => ws.id),
  );
  const capable = new Set(
    executors.filter((exec) => permissionModeAvailable(exec.capabilities, "full")).map((exec) => exec.id),
  );
  return agents.filter((agent) => ids.has(agent.workspaceId) && capable.has(agent.executor) && eligible(agent));
}

export async function enableFullAutopilot(api: ShellApi, source: Agent, item: ItemOf<"permission_request">) {
  const { host, t } = api;
  const key = permissionHostKey(host, source);
  const settings = readPermissionSettings(host.getState(), key);
  if (!settings || !canEnableFullAutopilot(host, source.workspaceId)) return;
  const agents = targets(host, source);
  if (!agents.some((agent) => agent.id === source.id)) return;
  const owner = host.directory?.sourceForWorkspace(source.workspaceId)?.host ?? host.getState().host;
  const confirmed = await api.overlays.confirm({
    title: t("set.perm.preset.unrestrictedConfirmTitle"),
    body: (
      <>
        <strong>
          {t("approval.autopilotScope", { host: owner?.name ?? t("host.localService"), count: agents.length })}
        </strong>
        <br />
        {t("set.perm.preset.unrestrictedConfirmBody")}
      </>
    ),
    ok: t("set.perm.preset.unrestrictedConfirmOk"),
    danger: true,
  });
  if (!confirmed) return;

  const currentTarget = (target: Agent) => {
    const state = host.getState();
    const current = state.agents.find((agent) => agent.id === target.id);
    if (
      !current ||
      !eligible(current) ||
      current.executor !== target.executor ||
      current.permissionMode !== target.permissionMode ||
      current.workspaceId !== target.workspaceId ||
      permissionHostKey(host, current) !== key ||
      !state.workspaces.some((ws) => ws.id === target.workspaceId && !ws.archived)
    )
      return null;
    return current;
  };
  const latest = host.getState();
  if (
    !latest.conversations[source.id]?.items.some(
      (it) => it.id === item.id && it.kind === "permission_request" && it.status === "pending",
    )
  )
    return;
  if (
    !currentTarget(source) ||
    !canEnableFullAutopilot(host, source.workspaceId) ||
    readPermissionSettings(latest, key)?.revision !== settings.revision
  ) {
    return { error: t("approval.autopilotChanged") };
  }
  // Persist the Host preset first. A scoped device or a failed settings write must not approve anything.
  try {
    await saveHostPermissionPrefs(host, key, (prefs) => applyPermissionPreset(prefs, "unrestricted"), {
      preset: "unrestricted",
    });
  } catch (error) {
    return { error: t("set.perm.saveFailed", { message: formatUserError(error, t) }) };
  }

  // Use the normal command path for existing sessions, preserving model choices and native mode negotiation.
  const configure = async (target: Agent) => {
    const current = currentTarget(target);
    if (!current) return { error: t("approval.autopilotChanged") };
    return runCommand(host, "agent.configure", {
      agentId: current.id,
      model: current.model,
      effort: current.effort,
      permissionMode: "full",
    });
  };
  const result = await configure(source);
  let failures = result.error ? 1 : 0;
  const others = agents.filter((agent) => agent.id !== source.id);
  for (let i = 0; i < others.length; i += 4) {
    const batch = await Promise.all(others.slice(i, i + 4).map(configure));
    failures += batch.filter((outcome) => outcome.error).length;
  }
  if (failures) {
    api.overlays.toast(t("approval.autopilotPartial", { count: failures }), { kind: "err" });
    if (!result.error) return;
  }
  return result;
}
