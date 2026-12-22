import { HostRequestError, type HostState, type HostStore } from "@ramulus/client";
import {
  defaultPermissionPrefs,
  type HostPermissionSettings,
  markFullAccessConfirmed,
  type PermissionMode,
  type PermissionPrefs,
  type PermissionPresetId,
  shouldConfirmFullAccess,
} from "@ramulus/core";
import { formatUserError } from "../errors.ts";
import { useHostStore, useHostTree } from "../host.tsx";
import type { T } from "../i18n.tsx";
import type { ShellApi } from "../shell/api.ts";

type HostKey = string | null | undefined;
const DEFAULT_PREFS = defaultPermissionPrefs();

export function permissionHostKey(
  host: HostStore,
  target: { workspaceId?: string | null; hostId?: string | null },
): HostKey {
  if (!host.directory) return undefined;
  if (target.workspaceId) return host.directory.sourceForWorkspace(target.workspaceId)?.key ?? null;
  const state = host.getState();
  return state.hostSources?.find((source) => source.host?.id === (target.hostId ?? state.host?.id))?.key ?? null;
}

export function readPermissionSettings(state: HostState, hostKey: HostKey) {
  if (hostKey === null) return undefined;
  return hostKey === undefined ? state.permissionSettings : state.permissionSettingsByHost?.[hostKey];
}

export function useHostPermissionPrefs(workspaceId: string | null | undefined): PermissionPrefs {
  const host = useHostStore();
  return useHostTree(
    (state) =>
      readPermissionSettings(state, permissionHostKey(host, { workspaceId: workspaceId ?? null }))?.prefs ??
      DEFAULT_PREFS,
  );
}

export async function saveHostPermissionPrefs(
  host: HostStore,
  hostKey: HostKey,
  change: (prefs: PermissionPrefs) => PermissionPrefs,
  options?: { preset?: PermissionPresetId; memory?: boolean },
): Promise<boolean> {
  const state = host.getState();
  const source = state.hostSources?.find((item) => item.key === hostKey);
  const connected = hostKey === undefined ? state.connection === "live" : source?.connection === "live";
  let current = readPermissionSettings(state, hostKey);
  const save = host.client.updatePermissionSettings;
  if (hostKey === null || !connected || !current || !save || current.writeScope === "none") {
    if (options?.memory) return false;
    throw new HostRequestError(503, "host_disconnected", "Host permission settings are unavailable");
  }
  const withScope = (next: PermissionPrefs, previous: PermissionPrefs, scope: HostPermissionSettings["writeScope"]) =>
    scope === "workspace" && options?.memory ? { ...next, lastUsed: previous.lastUsed } : next;

  const prefs = change(current.prefs);
  if (prefs === current.prefs && !options?.preset) return true;
  try {
    await save(
      {
        revision: current.revision,
        prefs: withScope(prefs, current.prefs, current.writeScope),
        ...(options?.preset ? { preset: options.preset } : {}),
      },
      undefined,
      hostKey,
    );
  } catch (error) {
    if (
      !options?.memory ||
      !host.client.getPermissionSettings ||
      !(error instanceof HostRequestError) ||
      error.code !== "permission_settings_changed"
    )
      throw error;
    current = await host.client.getPermissionSettings(undefined, hostKey);
    if (current.writeScope === "none") return false;
    const latest = change(current.prefs);
    if (latest !== current.prefs) {
      await save(
        { revision: current.revision, prefs: withScope(latest, current.prefs, current.writeScope) },
        undefined,
        hostKey,
      );
    }
  }
  return true;
}

export function rememberHostPermission(
  api: ShellApi,
  t: T,
  hostKey: HostKey,
  change: (prefs: PermissionPrefs) => PermissionPrefs,
): Promise<boolean> {
  return saveHostPermissionPrefs(api.host, hostKey, change, { memory: true }).catch((error) => {
    api.overlays.toast(t("set.perm.saveFailed", { message: formatUserError(error, t) }), { kind: "err" });
    return false;
  });
}

export function notifyPermissionChange(
  api: ShellApi,
  t: T,
  mode: PermissionMode,
  outcome: { permissionEffect?: "applied" | "deferred_to_next_turn"; autoApprovedCount?: number },
) {
  const label = t(`perm.${mode}`);
  const count = outcome.autoApprovedCount ?? 0;
  if (outcome.permissionEffect === "deferred_to_next_turn") {
    api.overlays.toast(
      count > 0 ? t("perm.approvedBeforeSwitch", { label, count }) : t("perm.appliedNextTurn", { label }),
      { kind: "info" },
    );
  } else {
    api.overlays.toast(count > 0 ? t("perm.appliedAutoApproved", { label, count }) : t("perm.appliedNow", { label }), {
      kind: "ok",
    });
  }
}

export async function confirmHostFullAccess(api: ShellApi, t: T, hostKey: HostKey, scope: string) {
  return confirmLaunchFullAccess(api, t, hostKey, scope);
}

/** A pending worktree has no workspace ID yet. Never read or save consent against its source. */
export async function confirmLaunchFullAccess(api: ShellApi, t: T, hostKey: HostKey, scope: string | null) {
  const prefs = readPermissionSettings(api.host.getState(), hostKey)?.prefs ?? DEFAULT_PREFS;
  if (scope === null ? prefs.fullConfirm === "never" : !shouldConfirmFullAccess(prefs, scope)) return true;
  const ok = await api.overlays.confirm({
    title: t("perm.fullConfirmTitle"),
    body: t("perm.fullConfirmBody"),
    ok: t("perm.fullConfirmOk"),
    danger: true,
  });
  if (ok && scope !== null && prefs.fullConfirm === "once") {
    await rememberHostPermission(api, t, hostKey, (latest) =>
      latest.fullConfirm === "once" ? markFullAccessConfirmed(latest, scope) : latest,
    );
  }
  return ok;
}
