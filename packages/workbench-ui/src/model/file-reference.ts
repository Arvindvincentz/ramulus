import type { HostState } from "@ramulus/client";
import {
  companionFsWorkspaceId,
  extractHostIdFromScopeKey,
  formatRamulusUri,
  hostFsAbsolutePath,
  isCompanionFsWorkspaceId,
  isHostFsWorkspaceId,
  isSpecFsWorkspaceId,
  parseCompanionFsWorkspaceId,
  parseSpecFsWorkspaceId,
  type RamulusUriTarget,
  specFsWorkspaceId,
  splitHostScope,
  unscopeIdentifier,
  workspaceIdScope,
} from "@ramulus/core";

export type FileTarget = Extract<RamulusUriTarget, { kind: "file" | "diff" }>;

/** These IDs route file requests but do not identify workspaces in the Host snapshot. */
export function isVirtualFileRoot(id: string | null): boolean {
  return isHostFsWorkspaceId(id) || isCompanionFsWorkspaceId(id) || isSpecFsWorkspaceId(id);
}

export function resolveReferenceWorkspace(state: HostState, workspaceId: string, hostId?: string): string | undefined {
  const matches = (id: string, owner?: string) =>
    (workspaceId === id || workspaceId === unscopeIdentifier(id)) &&
    (!hostId || (extractHostIdFromScopeKey(splitHostScope(id).sourceKey) ?? owner ?? state.host?.id) === hostId);
  const ws = state.workspaces?.find((w) => matches(w.id, w.hostId));
  if (ws) return ws.id;
  if (parseCompanionFsWorkspaceId(workspaceId)) {
    const companion = (state.allCompanions ?? state.companions ?? []).find((c) =>
      matches(companionFsWorkspaceId(c.companionId), c.hostId),
    );
    if (companion) return companionFsWorkspaceId(companion.companionId);
  }
  if (parseSpecFsWorkspaceId(workspaceId)) {
    const spec = state.specs?.find((s) => matches(specFsWorkspaceId(s.id)));
    if (spec) return specFsWorkspaceId(spec.id);
  }
  if (hostId && isHostFsWorkspaceId(workspaceId)) {
    const owner = state.workspaces?.find((w) => w.hostId === hostId);
    if (owner) return workspaceIdScope(owner.id) + unscopeIdentifier(workspaceId);
  }
  return !hostId || state.host?.id === hostId ? workspaceId : undefined;
}

export function referenceRoot(state: HostState, workspaceId: string) {
  const companionId = parseCompanionFsWorkspaceId(workspaceId);
  if (companionId)
    return (state.allCompanions ?? state.companions ?? []).find((c) => c.companionId === companionId)?.workspacePath;
  const specId = parseSpecFsWorkspaceId(workspaceId);
  if (specId) return state.specs?.find((s) => s.id === specId)?.rootPath;
  return state.workspaces?.find((w) => w.id === workspaceId)?.path;
}

export function absoluteFilePath(workspaceId: string, root: string | null | undefined, path: string) {
  const absolute = hostFsAbsolutePath(workspaceId, path);
  if (absolute) return absolute;
  if (!root) return undefined;
  const windows = root.includes("\\") && !root.includes("/");
  const base = root.replace(/[\\/]+$/, "");
  return windows ? `${base}\\${path.replaceAll("/", "\\")}` : `${base}/${path}`;
}

export function fileReferenceUri(target: FileTarget) {
  const scope = splitHostScope(target.workspaceId ?? "").sourceKey;
  return formatRamulusUri({ ...target, hostId: target.hostId ?? extractHostIdFromScopeKey(scope) });
}

export function fileLocationSuffix(target: Extract<FileTarget, { kind: "file" }>) {
  if (!target.line) return target.anchor ? `#${target.anchor}` : "";
  const col = target.col ? `:${target.col}` : "";
  const end = target.endLine && target.endLine > target.line ? `-${target.endLine}` : "";
  return `:${target.line}${col}${end}`;
}
