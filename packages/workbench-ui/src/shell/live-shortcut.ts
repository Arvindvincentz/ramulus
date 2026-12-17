import { computerSnapshotScope, enterComputerSession, useComputerDestStore } from "../destinations/computer/store.ts";
import { formatUserError } from "../errors.ts";
import { keyArg, keyType, type ShellApi } from "./api.ts";

/** A split pane can display another project while ui.ws still names the sidebar. */
function liveShortcutContext(api: ShellApi) {
  const ui = api.ui.getState();
  if (api.overlays.hasOverlay() || ui.settings || ui.palette || ui.cheatsheet || ui.onboarding) return null;
  const state = api.host.getState();
  const key = api.activeKey();
  const kind = key && keyType(key);
  const route = ui.dest === "computer" ? useComputerDestStore.getState().route : null;
  const sessionId = route?.view === "session" ? route.sessionId : key && kind === "computer" ? keyArg(key) : null;
  const session = sessionId ? state.computerSessions?.find((s) => s.id === sessionId) : null;
  // Desktop already focused the window. Leave the visible Live session (or a
  // stopped session awaiting human action) in place without opening a second one.
  if (sessionId && (!session || session.mode === "live" || session.state === "stopped" || session.state === "closed"))
    return null;

  const workspaceId = session
    ? session.workspaceId
    : key
      ? (api.dests.workbench.tabs?.wsOf?.(key, state, ui) ?? null)
      : ui.dest === "workbench"
        ? ui.ws
        : null;
  const agentId = session?.agentId ?? (key && (kind === "agent" || kind === "goal") ? keyArg(key) : null);
  if (agentId && !workspaceId) return null;

  const directory = api.host.directory;
  const owner = sessionId ? directory?.sourceForComputerSession?.(sessionId) : undefined;
  const source = workspaceId ? directory?.sourceForWorkspace(workspaceId) : undefined;
  if (directory && ((workspaceId && !source) || (sessionId && !owner && !source))) return null;
  if (owner && source && owner.key !== source.key) return null;
  const hostKey = owner?.key ?? source?.key ?? state.hostSources?.find((s) => s.local)?.key ?? null;
  const scope = computerSnapshotScope(api.host, hostKey ?? "local");
  return { dest: ui.dest, key, sessionId, hostKey, workspaceId, agentId, scope };
}

export function createLiveShortcut(api: ShellApi) {
  let pending = false;
  let disposed = false;
  async function run() {
    if (pending || disposed) return;
    const origin = liveShortcutContext(api);
    if (!origin) return;
    pending = true;
    try {
      const { openLiveEntry } = await import("../computer/LiveEntry.tsx");
      if (disposed || JSON.stringify(liveShortcutContext(api)) !== JSON.stringify(origin)) return;
      const { dest, workspaceId, agentId, hostKey } = origin;
      openLiveEntry(api, {
        workspaceId,
        hostKey,
        ...(agentId ? { agentId } : {}),
        ...(dest === "computer" ? { onDeviceSession: (id: string) => enterComputerSession(api.ui, id) } : {}),
      });
    } catch (err) {
      if (!disposed) api.overlays.toast(formatUserError(err, api.t), { kind: "err" });
    } finally {
      pending = false;
    }
  }
  return {
    run,
    dispose: () => {
      disposed = true;
    },
  };
}
