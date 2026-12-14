// Shared cross-workspace & cross-worktree file navigation helper used across Markdown streams,
// DocumentPreview, Thread tool calls/diffs, OrchestrationCards, Companion, Design, History & Spec.
import {
  hostFsLocation,
  isCompanionFsWorkspaceId,
  isSafeRamulusHref,
  type Workspace,
  workspaceIdScope,
} from "@ramulus/core";
import { formatUserError } from "../../errors.ts";
import { runCommand } from "../../host.tsx";
import { openRamulusUri } from "../../model/ramulus-navigation.ts";
import type { OpenBesideOption, ShellApi } from "../../shell/api.ts";
import { writeClipboardText } from "../actions.tsx";
import { fileKey } from "../keys.ts";
import {
  type FileLocationRange,
  parsePathWithLocation,
  resolveFileTarget,
  type WorkspacePathCandidate,
} from "../rich/workspace-href.ts";
import { requestFileJump } from "./file-sessions.ts";

export function toWorkspaceCandidates(workspaces: readonly Workspace[]): WorkspacePathCandidate[] {
  return workspaces.map((w) => ({
    id: w.id,
    path: w.path,
    hostId: w.hostId,
    repoKey: w.git?.repoKey ?? null,
    branch: w.branch,
    name: w.name,
    archived: w.archived,
  }));
}

/** Returns all active sibling Worktrees sharing the same Git repo on the same Host (primary first). */
export function findWorktreeFamily(ws: Workspace | undefined, workspaces: readonly Workspace[]): Workspace[] {
  if (!ws?.git?.repoKey) return [];
  return workspaces
    .filter((w) => !w.archived && w.hostId === ws.hostId && w.git?.repoKey === ws.git?.repoKey)
    .sort((a, b) => {
      if (a.primary !== b.primary) return a.primary ? -1 : 1;
      const aLabel = a.branch ?? a.name;
      const bLabel = b.branch ?? b.name;
      return aLabel.localeCompare(bLabel);
    });
}

export interface OpenWorkspaceFileOptions {
  workspaceId: string;
  path: string;
  line?: number | undefined;
  col?: number | undefined;
  endLine?: number | undefined;
  anchor?: string | undefined;
  paneId?: string | undefined;
  beside?: OpenBesideOption | undefined;
  split?: "right" | "down" | undefined;
  replaceKey?: string | undefined;
}

/**
 * Opens a workspace-relative file tab, stripping any accidental trailing `:line[:col]`/`#L`
 * suffix into a clean `FileJumpRequest` before opening.
 */
export function openWorkspaceFile(api: ShellApi, opts: OpenWorkspaceFileOptions): void {
  const parsed = parsePathWithLocation(opts.path);
  const cleanPath = parsed.path.replace(/^(?:\.\/)+/, "").replace(/^\/+/, "");
  if (!cleanPath) return;

  const line = opts.line ?? parsed.location.line;
  const col = opts.col ?? parsed.location.col;
  const endLine = opts.endLine ?? parsed.location.endLine;
  const anchor = opts.anchor ?? parsed.location.anchor;
  if (line !== undefined || anchor) {
    requestFileJump(opts.workspaceId, cleanPath, { line, col, endLine, anchor });
  }

  const key = fileKey(opts.workspaceId, cleanPath);
  if (opts.replaceKey) {
    api.replaceKey(opts.replaceKey, key);
    return;
  }
  api.openTab(key, {
    dest:
      isCompanionFsWorkspaceId(opts.workspaceId) || api.ui.getState().dest === "companion" ? "companion" : "workbench",
    ...(opts.split
      ? { split: opts.split }
      : { beside: opts.beside !== undefined ? opts.beside : opts.paneId ? { paneId: opts.paneId } : true }),
  });
}

export interface OpenFileLinkOptions {
  href: string;
  activeWorkspaceId?: string | null | undefined;
  activeWorkspacePath?: string | null | undefined;
  baseFilePath?: string | null | undefined;
  paneId?: string | undefined;
  beside?: OpenBesideOption | undefined;
}

/**
 * Unified link handler for Markdown links, `file://` URLs, editor deep-links, relative doc links,
 * and cross-worktree / cross-workspace paths (including Host-side unregistered Worktree discovery).
 */
export function openWorkspaceFileLink(api: ShellApi, opts: OpenFileLinkOptions): void {
  const trimmed = opts.href.trim();
  if (!trimmed) return;

  if (isSafeRamulusHref(trimmed)) {
    if (
      openRamulusUri(api, trimmed, {
        activeWorkspaceId: opts.activeWorkspaceId,
        paneId: opts.paneId,
        beside: opts.beside,
      })
    ) {
      return;
    }
  }

  if (/^https?:\/\//i.test(trimmed)) {
    if (api.platform.openExternal) api.platform.openExternal(trimmed);
    else globalThis.open?.(trimmed, "_blank", "noopener,noreferrer");
    return;
  }

  const workspaces = api.host.getState().workspaces;
  const candidates = toWorkspaceCandidates(workspaces);
  const resolved = resolveFileTarget({
    href: trimmed,
    activeWorkspaceId: opts.activeWorkspaceId,
    activeWorkspacePath: opts.activeWorkspacePath,
    baseFilePath: opts.baseFilePath,
    workspaces: candidates,
  });

  if (resolved.kind === "workspace") {
    openWorkspaceFile(api, {
      workspaceId: resolved.workspaceId,
      path: resolved.path,
      line: resolved.line,
      col: resolved.col,
      endLine: resolved.endLine,
      anchor: resolved.anchor,
      paneId: opts.paneId,
      beside: opts.beside,
    });
    return;
  }

  if (resolved.kind !== "external-local") return;

  const absPath = resolved.absPath;
  const loc: FileLocationRange = {
    ...(resolved.line !== undefined ? { line: resolved.line } : {}),
    ...(resolved.col !== undefined ? { col: resolved.col } : {}),
    ...(resolved.endLine !== undefined ? { endLine: resolved.endLine } : {}),
    ...(resolved.anchor ? { anchor: resolved.anchor } : {}),
  };

  const notFoundToast = () => {
    api.overlays.toast(api.t("file.notFound", { name: basenameOf(absPath) }), {
      kind: "err",
      detail: absPath,
      action: copyPathAction(api, absPath),
      dedupeKey: `file-link:${absPath}`,
    });
  };
  const openOnHost = (target: string) => {
    const located = hostFsLocation(target, opts.activeWorkspaceId);
    if (!located) {
      notFoundToast();
      return;
    }
    openWorkspaceFile(api, {
      workspaceId: located.workspaceId,
      path: located.path,
      ...loc,
      paneId: opts.paneId,
      beside: opts.beside,
    });
  };

  if (!absPath.startsWith("/") && !absPath.startsWith("~/") && !/^[A-Za-z]:\//.test(absPath)) {
    notFoundToast();
    return;
  }
  if (!api.host.client.workspaceLocate) {
    openOnHost(absPath);
    return;
  }

  void api.host.client
    .workspaceLocate(absPath, opts.activeWorkspaceId ? { workspaceId: opts.activeWorkspaceId } : undefined)
    .then(async (located) => {
      if (located.matchedWorkspace) {
        const matchedWorkspace = located.matchedWorkspace;
        const rel = located.relativePath?.replace(/^\/+/, "") ?? "";
        if (rel) {
          openWorkspaceFile(api, {
            workspaceId: matchedWorkspace.id,
            path: rel,
            ...loc,
            paneId: opts.paneId,
            beside: opts.beside,
          });
          return;
        }
        api.ui.getState().set(() => ({ ws: matchedWorkspace.id }));
        return;
      }

      if (located.unregisteredWorktree) {
        const wt = located.unregisteredWorktree;
        const ok = await api.overlays.confirm({
          title: api.t("wt.registerAndOpenTitle"),
          body: api.t("wt.registerAndOpenBody", {
            path: wt.relativePath || wt.path,
            branch: wt.branch ?? wt.path.split("/").pop() ?? wt.path,
            project: wt.projectName || wt.projectId,
          }),
          ok: api.t("wt.registerAndOpenOk"),
        });
        if (!ok) return;
        const added = await runCommand(api.host, "workspace.add", {
          projectId: wt.projectId,
          path: wt.path,
          name: null,
        });
        if (added.error) {
          api.overlays.toast(formatUserError(added.error, api.t), { kind: "err" });
          return;
        }
        const newWsId =
          added.receipt?.result?.workspaceId ??
          api.host.getState().workspaces.find((w) => w.path === wt.path && !w.archived)?.id;
        if (!newWsId) return;
        if (wt.relativePath) {
          openWorkspaceFile(api, {
            workspaceId: newWsId,
            path: wt.relativePath,
            ...loc,
            paneId: opts.paneId,
            beside: opts.beside,
          });
        } else {
          api.ui.getState().set(() => ({ ws: newWsId }));
        }
        return;
      }

      if (!located.exists) {
        notFoundToast();
        return;
      }
      const target = located.resolvedPath ?? absPath;
      if (located.entryKind === "directory") {
        const local = opts.activeWorkspaceId ? api.host.isLocalWorkspace?.(opts.activeWorkspaceId) !== false : true;
        api.overlays.toast(api.t("file.folderOutsideWorkspace", { name: basenameOf(target) }), {
          kind: "info",
          detail: target,
          dedupeKey: `file-link:${target}`,
          action: local
            ? {
                label: api.t("file.addFolderAsWorkspace"),
                run: () => api.actions.addWorkspace(null, { initialPath: target }),
              }
            : copyPathAction(api, target),
        });
        return;
      }
      openOnHost(target);
    })
    .catch((err: unknown) => {
      api.overlays.toast(formatUserError(err, api.t), { kind: "err", detail: absPath });
    });
}

function basenameOf(path: string): string {
  return (
    path
      .replace(/[\\/]+$/, "")
      .split(/[\\/]/)
      .pop() || path
  );
}

function copyPathAction(api: ShellApi, path: string): { label: string; run: () => void } {
  return {
    label: api.t("file.copyFullPath"),
    run: () =>
      void writeClipboardText(path).then((ok) => {
        api.overlays.toast(ok ? api.t("ws.pathCopied") : api.t("common.copyFailed"), { kind: ok ? "ok" : "err" });
      }),
  };
}

/**
 * Picks the Workspace whose Agent draft receives a Host filesystem file: the active Workspace when it lives on
 * the same Host, otherwise the first usable Workspace on that Host.
 */
export function hostFsDraftWorkspace(api: ShellApi, hostFsWorkspaceId: string): string | null {
  const scope = workspaceIdScope(hostFsWorkspaceId);
  const sameHost = (id: string) =>
    scope ? workspaceIdScope(id) === scope : api.host.isLocalWorkspace ? api.host.isLocalWorkspace(id) : true;
  const workspaces = api.host.getState().workspaces.filter((w) => !w.archived && !w.unavailable && sameHost(w.id));
  const active = api.ui.getState().ws;
  if (active && workspaces.some((w) => w.id === active)) return active;
  return workspaces.find((w) => w.primary)?.id ?? workspaces[0]?.id ?? null;
}

export interface ResolvedToolPath {
  workspaceId: string;
  path: string;
  /** Path to show: workspace-relative for Workspace files, absolute for Host files outside every Workspace. */
  displayPath: string;
  hostFs: boolean;
  crossWorkspace: boolean;
  isSiblingWorktree: boolean;
  workspaceLabel: string | null;
}

/**
 * Resolves a tool-call location or diff path (including `external: true` absolute paths)
 * against the active workspace and same-Host registered sibling worktrees / workspaces.
 */
export function resolveToolPathTarget(
  rawPath: string,
  external: boolean | undefined,
  activeWorkspaceId: string,
  workspaces?: readonly WorkspacePathCandidate[] | null,
): ResolvedToolPath | null {
  if (!rawPath) return null;
  if (!external) {
    const clean = parsePathWithLocation(rawPath)
      .path.replace(/^(?:\.\/)+/, "")
      .replace(/^\/+/, "");
    return clean
      ? {
          workspaceId: activeWorkspaceId,
          path: clean,
          displayPath: clean,
          hostFs: false,
          crossWorkspace: false,
          isSiblingWorktree: false,
          workspaceLabel: null,
        }
      : null;
  }
  const candidates = workspaces ?? [];
  const activeWs = candidates.find((w) => w.id === activeWorkspaceId);
  const resolved = resolveFileTarget({
    href: rawPath,
    activeWorkspaceId,
    activeWorkspacePath: activeWs?.path ?? null,
    workspaces: candidates,
  });
  if (resolved.kind === "external-local") {
    const located = hostFsLocation(resolved.absPath, activeWorkspaceId);
    return located
      ? {
          workspaceId: located.workspaceId,
          path: located.path,
          displayPath: resolved.absPath,
          hostFs: true,
          crossWorkspace: true,
          isSiblingWorktree: false,
          workspaceLabel: null,
        }
      : null;
  }
  if (resolved.kind !== "workspace") return null;
  const targetWs = candidates.find((w) => w.id === resolved.workspaceId);
  return {
    workspaceId: resolved.workspaceId,
    path: resolved.path,
    displayPath: resolved.path,
    hostFs: false,
    crossWorkspace: resolved.crossWorkspace,
    isSiblingWorktree: resolved.isSiblingWorktree,
    workspaceLabel: targetWs ? (targetWs.branch ?? targetWs.name ?? null) : null,
  };
}
