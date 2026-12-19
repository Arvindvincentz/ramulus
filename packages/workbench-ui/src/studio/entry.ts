import { formatUserError } from "../errors.ts";
import type { ShellApi } from "../shell/api.ts";

// The workspace and conversation belong to the launching pane. Never infer them
// from whichever tab happens to have focus once the lazy editor has loaded.
export async function openVideoStudio(
  api: ShellApi,
  workspaceId: string,
  agentId?: string | null,
  current?: () => boolean,
  id?: string,
  quick = false,
) {
  try {
    const { openStudioDialog } = await import("./StudioDialog.tsx");
    if (current && !current()) return;
    openStudioDialog(api, workspaceId, agentId ?? null, id, quick);
  } catch (err) {
    api.overlays.toast(formatUserError(err, api.t), { kind: "err" });
  }
}
