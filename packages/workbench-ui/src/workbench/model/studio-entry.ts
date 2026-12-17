import { isRemoteOnlyPlatform } from "../../platform.ts";
import type { ShellApi } from "../../shell/api.ts";
import { openVideoStudio } from "../../studio/entry.ts";

// Studio output belongs to the invoking local workspace. A selected remote
// Host, an unavailable checkout or a stale menu must never retarget a capture.
export function workspaceStudio(api: ShellApi, id: string | null, agentId?: string) {
  if (!id || isRemoteOnlyPlatform(api.platform)) return null;
  const workspace = api.host.getState().workspaces.find((w) => w.id === id);
  if (!workspace || workspace.archived || workspace.unavailable || workspace.role === "companion") return null;
  const source = api.host.directory?.sourceForWorkspace(id);
  if (api.host.directory && !source?.local) return null;
  const { hostId, path } = workspace;
  const hostKey = source?.key;
  const current = () => {
    const activeSource = api.host.directory?.sourceForWorkspace(id);
    const live = api.host.getState().workspaces.find((w) => w.id === id);
    return (
      !!live &&
      live.hostId === hostId &&
      live.path === path &&
      !live.archived &&
      !live.unavailable &&
      live.role !== "companion" &&
      (!api.host.directory || (activeSource?.local === true && activeSource.key === hostKey))
    );
  };
  return {
    label: api.t("studio.title"),
    icon: "film" as const,
    sub: api.t("studio.entry.workspace", { workspace: workspace.name }),
    run: () => {
      if (!current()) {
        api.overlays.toast(api.t("studio.noWorkspace"), { kind: "err" });
        return;
      }
      void openVideoStudio(api, id, agentId, current);
    },
  };
}
