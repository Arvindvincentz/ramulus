import { cacheScopeKey, type HostStore } from "@ramulus/client";
import type { ShellApi } from "../shell/api.ts";

export function liveNotesKey(host: Pick<HostStore, "scopeForResource">, workspaceId: string | null | undefined) {
  if (!workspaceId) return null;
  const scope = host.scopeForResource?.(workspaceId);
  return scope ? JSON.stringify([cacheScopeKey(scope), workspaceId]) : null;
}

/** Read only at explicit sharing or restart. Never copy model responses,
 * captured text, credentials or inferred preferences into these fields. */
export function liveStartOptions(api: ShellApi, workspaceId: string | null | undefined) {
  const key = liveNotesKey(api.host, workspaceId);
  const notes = key ? api.ui.getState().computerPrefs.liveNotes?.[key] : undefined;
  const instructions = [notes?.instructions, notes?.memory]
    .filter((part): part is string => typeof part === "string")
    .map((part) => part.trim().slice(0, 1600))
    .filter(Boolean)
    .join("\n");
  return instructions ? { instructions } : {};
}
