// Pure Workbench breadcrumb resolution rules:
// - Collapse redundant Project / Workspace segments when they share the same name
//   (e.g. Project "ramulus" -> primary Workspace "ramulus").
// - Detect duplicate visual avatars between a visible Project crumb and its child Workspace
//   so identical GitHub owner / custom icons are not repeated side by side.
// - Fold a Worktree's branch badge into the Workspace segment when the Worktree is named
//   after its own branch (avoiding `feat/foo [feat/foo]`).
import { type EntityAvatar, type Project, resolveProjectGitHub, type Workspace } from "@ramulus/core";

function normalizeCrumbName(name: string | null | undefined): string {
  return (name ?? "").trim().toLowerCase();
}

export function sameCrumbName(a: string | null | undefined, b: string | null | undefined): boolean {
  const normalized = normalizeCrumbName(a);
  return Boolean(normalized && normalized === normalizeCrumbName(b));
}

function avatarSignature(
  avatar: EntityAvatar | null | undefined,
  opts: { githubOwner: string | null; fallbackIcon?: string; brandMark?: boolean },
): string | null {
  if (!avatar && opts.brandMark) return "brand-mark";
  const mode = avatar?.kind ?? "auto";
  if (mode === "image" && avatar?.kind === "image") return `image:${avatar.dataUrl}`;
  if (mode === "emoji" && avatar?.kind === "emoji") return `emoji:${avatar.emoji}:${avatar.tone ?? "auto"}`;
  if (mode === "icon" && avatar?.kind === "icon") return `icon:${avatar.icon}:${avatar.tone ?? "auto"}`;
  if (mode === "monogram" && avatar?.kind === "monogram") {
    return `monogram:${avatar.text.trim().toLowerCase()}:${avatar.tone ?? "auto"}`;
  }
  if (mode === "github" && avatar?.kind === "github") {
    return `github:${avatar.owner.trim().toLowerCase()}`;
  }
  if (opts.githubOwner) return `github:${opts.githubOwner.trim().toLowerCase()}`;
  if (!avatar && opts.fallbackIcon) return `sys:${opts.fallbackIcon}`;
  return null;
}

export interface WorkbenchCrumbModel {
  /** Whether to show a separate Project ancestor segment before the Workspace segment. */
  showProject: boolean;
  /** Whether the Workspace avatar duplicates the visible Project avatar (hidden while Project is visible). */
  duplicateWorkspaceAvatar: boolean;
  /** When Project and Workspace collapse into one segment, prefer an explicit custom Project avatar over an auto Workspace avatar. */
  preferProjectAvatarWhenCollapsed: boolean;
  /** Whether to display a standalone branch capsule pill after the Workspace segment. */
  showBranchPill: boolean;
  /** Whether a Worktree's name already equals its branch so the branch icon folds into the Workspace button. */
  foldBranchIntoWorkspace: boolean;
}

export function resolveWorkbenchCrumb(
  project: Pick<Project, "id" | "name" | "personal" | "groupKey" | "avatar"> | undefined,
  workspace: Pick<Workspace, "id" | "name" | "branch" | "role" | "worktree" | "git" | "avatar">,
  workspaces: readonly Pick<Workspace, "projectId" | "archived" | "primary" | "git">[],
): WorkbenchCrumbModel {
  const namesMatch = Boolean(project && sameCrumbName(project.name, workspace.name));
  const showProject = Boolean(project && !namesMatch);

  const isSystemSpace = workspace.role === "home" || workspace.role === "companion";
  const projectGh = project && !project.personal ? resolveProjectGitHub(project, workspaces) : null;
  const projectSig = project
    ? avatarSignature(project.avatar, {
        githubOwner: projectGh?.owner ?? null,
        ...(project.personal ? { fallbackIcon: "user" } : {}),
      })
    : null;
  const wsSig = avatarSignature(workspace.avatar, {
    githubOwner: isSystemSpace ? null : (workspace.git?.github?.owner ?? null),
    ...(workspace.role === "home" ? { fallbackIcon: "home" } : {}),
    brandMark: workspace.role === "companion",
  });

  const duplicateWorkspaceAvatar = Boolean(showProject && projectSig && wsSig && projectSig === wsSig);

  const hasExplicitProjectAvatar = Boolean(project?.avatar && project.avatar.kind !== "auto");
  const hasExplicitWsAvatar = Boolean(workspace.avatar && workspace.avatar.kind !== "auto");
  const preferProjectAvatarWhenCollapsed = Boolean(namesMatch && hasExplicitProjectAvatar && !hasExplicitWsAvatar);

  const branch = workspace.branch?.trim() || null;
  const foldBranchIntoWorkspace = Boolean(branch && workspace.worktree && sameCrumbName(workspace.name, branch));

  return {
    showProject,
    duplicateWorkspaceAvatar,
    preferProjectAvatarWhenCollapsed,
    showBranchPill: Boolean(branch && !foldBranchIntoWorkspace),
    foldBranchIntoWorkspace,
  };
}
