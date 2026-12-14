// Unified Project, Workspace, and Git Worktree visual identity mark.
// Use the shared GitHub image when linked and a two-character monogram while it is unavailable.
import {
  deriveMonogram,
  type EntityAvatar as EntityAvatarModel,
  normalizeMonogramInput,
  type Project,
  resolveAvatarTone,
  resolveProjectGitHub,
  type Workspace,
} from "@ramulus/core";
import { memo, useEffect, useState } from "react";
import { BrandMark, Icon, type IconName } from "../icons.tsx";
import { type GitHubAvatarStatus, useGitHubAvatar } from "../model/github-avatar.ts";

export type EntityAvatarSize = "xs" | "sm" | "md" | "lg" | "xl" | "hero";

export interface EntityAvatarProps {
  avatar?: EntityAvatarModel | null | undefined;
  name: string;
  /** Stable seed for deterministic warm color selection (defaults to `name`). */
  seed?: string | undefined;
  /** Auto-detected GitHub owner used when `avatar` is null or `kind === "auto"`. */
  githubOwner?: string | null | undefined;
  /** Owning project/workspace ID so multi-Host setups route GitHub avatar fetches to the right Host. */
  resourceId?: string | undefined;
  /** Strip common Git branch prefixes (`feat/`, `fix/`) when deriving the 2-char fallback monogram. */
  isBranch?: boolean | undefined;
  /** Optional built-in fallback icon for system spaces (`personal`, `home`) when `avatar` is unset. */
  fallbackIcon?: IconName | undefined;
  /** Optional Ramulus BrandMark mode (used for the default Companion space when `avatar` is unset). */
  brandMark?: boolean | undefined;
  size?: EntityAvatarSize | undefined;
  /** Shows a subtle corner branch pip on larger Worktree avatars. */
  worktreeBadge?: boolean | undefined;
  className?: string | undefined;
  onGitHubStatus?: ((status: GitHubAvatarStatus) => void) | undefined;
}

export const EntityAvatar = memo(function EntityAvatar({
  avatar,
  name,
  seed,
  githubOwner,
  resourceId,
  isBranch,
  fallbackIcon,
  brandMark,
  size = "sm",
  worktreeBadge = false,
  className = "",
  onGitHubStatus,
}: EntityAvatarProps) {
  const effectiveSeed = seed || name || "ramulus";
  const mode = avatar?.kind ?? "auto";

  // Determine whether we should resolve an image URL (custom image, inline GitHub snapshot, or live Host GitHub fetch).
  const targetGitHubOwner = avatar?.kind === "github" ? avatar.owner : mode === "auto" ? (githubOwner ?? null) : null;
  const inlineImageUrl =
    avatar?.kind === "image"
      ? avatar.dataUrl
      : avatar?.kind === "github" && avatar.imageDataUrl
        ? avatar.imageDataUrl
        : null;

  const shouldFetchGitHub = Boolean(targetGitHubOwner && !inlineImageUrl);
  const gh = useGitHubAvatar(shouldFetchGitHub ? targetGitHubOwner : null, resourceId);

  const resolvedImageUrl = inlineImageUrl ?? (shouldFetchGitHub ? gh.url : null);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);

  useEffect(() => {
    if (!onGitHubStatus) return;
    if (inlineImageUrl && mode === "github") {
      onGitHubStatus("ready");
      return;
    }
    onGitHubStatus(shouldFetchGitHub ? gh.status : "idle");
  }, [onGitHubStatus, inlineImageUrl, mode, shouldFetchGitHub, gh.status]);

  const showImage = Boolean(resolvedImageUrl && failedUrl !== resolvedImageUrl);

  // Built-in default Companion workspace mark when uncustomized.
  if (!avatar && brandMark) {
    return (
      <span className={`eav is-${size} is-brand ${className}`.trim()} aria-hidden="true">
        <BrandMark />
      </span>
    );
  }

  const toneInput =
    avatar && "tone" in avatar
      ? avatar.tone
      : !avatar && fallbackIcon === "user"
        ? "jade"
        : !avatar && fallbackIcon === "home"
          ? "jade"
          : "auto";
  const tone = resolveAvatarTone(toneInput, effectiveSeed);

  const monogramText =
    avatar?.kind === "monogram"
      ? normalizeMonogramInput(avatar.text) || deriveMonogram(name, { isBranch: !!isBranch })
      : deriveMonogram(name, { isBranch: !!isBranch });

  const useSystemIcon = !avatar && Boolean(fallbackIcon) && !targetGitHubOwner;
  const glyphCount = Array.from(monogramText).length;
  const isCjk = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/.test(monogramText);

  const cls = [
    "eav",
    `is-${size}`,
    `tone-${tone}`,
    showImage ? "has-img" : "",
    mode === "emoji" ? "is-emoji" : "",
    mode === "icon" || useSystemIcon ? "is-icon" : "",
    worktreeBadge ? "has-wt-pip" : "",
    className,
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <span className={cls} data-kind={mode} data-tone={tone} aria-hidden="true">
      {showImage && resolvedImageUrl ? (
        <img
          className="eav-img"
          src={resolvedImageUrl}
          alt=""
          draggable={false}
          decoding="sync"
          onError={() => setFailedUrl(resolvedImageUrl)}
        />
      ) : mode === "icon" && avatar?.kind === "icon" ? (
        <span className="eav-ic">
          <Icon name={avatar.icon} />
        </span>
      ) : mode === "emoji" && avatar?.kind === "emoji" ? (
        <span className="eav-em">{avatar.emoji}</span>
      ) : useSystemIcon && fallbackIcon ? (
        <span className="eav-ic">
          <Icon name={fallbackIcon} />
        </span>
      ) : (
        <span className={`eav-mono${glyphCount === 1 ? " is-one" : ""}${isCjk ? " is-cjk" : ""}`}>{monogramText}</span>
      )}

      {worktreeBadge ? (
        <span className="eav-wt-pip">
          <Icon name="branch" />
        </span>
      ) : null}
    </span>
  );
});

export function ProjectAvatar({
  project,
  workspaces,
  size = "md",
  className = "",
}: {
  project: Pick<Project, "id" | "name" | "personal" | "groupKey" | "avatar">;
  workspaces?: readonly Pick<Workspace, "projectId" | "archived" | "primary" | "git">[];
  size?: EntityAvatarSize;
  className?: string;
}) {
  const gh = workspaces ? resolveProjectGitHub(project, workspaces) : null;
  return (
    <EntityAvatar
      avatar={project.avatar}
      name={project.name}
      seed={gh ? `${gh.owner}/${gh.repo}` : project.id || project.name}
      githubOwner={project.personal ? null : (gh?.owner ?? null)}
      resourceId={project.id}
      fallbackIcon={project.personal ? "user" : undefined}
      size={size}
      className={className}
    />
  );
}

export function WorkspaceAvatar({
  workspace,
  size = "sm",
  worktreeBadge = false,
  className = "",
}: {
  workspace: Pick<Workspace, "id" | "name" | "branch" | "role" | "worktree" | "git" | "avatar">;
  size?: EntityAvatarSize;
  worktreeBadge?: boolean;
  className?: string;
}) {
  const isSystemSpace = workspace.role === "home" || workspace.role === "companion";
  const displayName = workspace.worktree && workspace.branch ? workspace.branch : workspace.name;
  return (
    <EntityAvatar
      avatar={workspace.avatar}
      name={displayName || workspace.name}
      seed={
        workspace.worktree
          ? `${workspace.id}:${workspace.branch ?? workspace.name}`
          : (workspace.git?.repoKey ?? workspace.id)
      }
      githubOwner={isSystemSpace ? null : (workspace.git?.github?.owner ?? null)}
      resourceId={workspace.id}
      isBranch={workspace.worktree}
      fallbackIcon={workspace.role === "home" ? "home" : undefined}
      brandMark={workspace.role === "companion"}
      size={size}
      worktreeBadge={worktreeBadge && workspace.worktree}
      className={className}
    />
  );
}
