import type { HostStore } from "@ramulus/client";
import { isHostFsWorkspaceId, isSpecFsWorkspaceId } from "@ramulus/core";
import type { ShellApi } from "../shell/api.ts";
import type { MenuItem } from "../ui/overlays.tsx";
import { isLocalMediaHost } from "../workbench/rich/image-policy.ts";
import { absoluteFilePath, referenceRoot } from "./file-reference.ts";

/**
 * Resolves an absolute local disk path for a file inside a local Host workspace (or local Companion workspace).
 * Returns `null` for remote Hosts or invalid paths so remote files never pass local filesystem paths.
 */
export function resolveLocalWorkspaceFilePath(
  host: Pick<HostStore, "getState" | "isLocalResource" | "isLocalWorkspace"> | null | undefined,
  workspaceId: string | null | undefined,
  relPath: string | null | undefined,
): string | null {
  if (!host || !workspaceId || !relPath) return null;
  if (!isLocalMediaHost(host, workspaceId)) return null;
  const relative = relPath.replaceAll("\\", "/");
  if (/^(?:\/|[a-z]:)/i.test(relative) || relative.includes("\0") || relative.split("/").includes("..")) return null;

  const state = host.getState();
  const root = referenceRoot(state, workspaceId);
  const singleSpec = isSpecFsWorkspaceId(workspaceId) && root?.replaceAll("\\", "/").endsWith(`/${relative}`);
  const path = singleSpec ? root : absoluteFilePath(workspaceId, root, relative);
  if (!path) return null;
  if (!isHostFsWorkspaceId(workspaceId) && !isSpecFsWorkspaceId(workspaceId)) return path;

  // Virtual paths can point outside Desktop's authorized roots. Never use those
  // paths as local copy/download sources. Desktop still verifies realpath on use.
  const normalize = (p: string) => (/^[a-z]:/i.test(p) ? p.toLowerCase() : p).replaceAll("\\", "/");
  const target = normalize(path);
  const inside = (id: string, base?: string | null) =>
    !!base && target.startsWith(`${normalize(base).replace(/\/+$/, "")}/`) && isLocalMediaHost(host, id);
  return state.workspaces.some((w) => inside(w.id, w.path)) ||
    (state.allCompanions ?? state.companions ?? []).some((c) => inside(c.companionId, c.workspacePath))
    ? path
    : null;
}

export function fileRevealItems(api: ShellApi, workspaceId: string, path: string): MenuItem[] {
  const reveal = api.platform?.revealPath;
  if (!reveal) return [];
  const localPath = resolveLocalWorkspaceFilePath(api.host, workspaceId, path);
  return localPath ? [{ label: api.t("ws.reveal"), icon: "revealFolder", run: () => reveal(localPath) }] : [];
}
