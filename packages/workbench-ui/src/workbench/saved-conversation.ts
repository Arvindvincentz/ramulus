import type { HostStore } from "@ramulus/client";
import { findPane } from "../state/layout.ts";
import { readPersistedUiState } from "../state/ui-store.ts";
import { preloadConversation } from "./lazy-surfaces.ts";

function savedTab(storageKey: string): unknown {
  const state = readPersistedUiState(storageKey);
  if (!state) return null;
  const { dest = "workbench", ws, groups = {} } = state;
  if (dest !== "workbench" && dest !== "companion") return null;

  // Match ShellApi's scope before considering unscoped layouts from older clients.
  const companionId = state.selectedCompanionRef?.companionId;
  let group = dest === "companion" ? groups[`companion@${companionId ?? "-"}`] : groups[`workbench@${ws ?? "-"}`];
  if (!group) {
    const [first, second] = Object.keys(groups).filter((scope) => scope.startsWith(`${dest}@`));
    if (!first) group = groups[dest];
    else if (dest === "companion" && !companionId && !second) group = groups[first];
    else if (dest === "workbench" || !companionId) return null;
  }
  if (group) {
    if (!group.root || typeof group.focus !== "string") return null;
    const pane = findPane(group, group.focus);
    return pane && Array.isArray(pane.tabs) ? pane.tabs[pane.act ?? 0] : null;
  }
  if (dest === "companion" && typeof companionId === "string") {
    return !state.companionView || state.companionView === "talk" ? `companion-talk:${companionId}` : null;
  }
  const legacy = state as {
    active?: unknown;
    activeTab?: unknown;
    groups?: { activePaneId?: string; panes?: Record<string, { active?: unknown }> };
  };
  const paneId = legacy.groups?.activePaneId;
  return (paneId && legacy.groups?.panes?.[paneId]?.active) ?? legacy.active ?? legacy.activeTab;
}

/** Start the last focused conversation alongside Host startup and locale loading. */
export function preloadSavedConversation(
  store: Pick<HostStore, "loadConversation" | "loadCompanionMessages">,
  storageKey: string | null,
): void {
  if (!storageKey) return;
  let tab: unknown;
  try {
    tab = savedTab(storageKey);
  } catch {
    // A malformed split tree must not block startup.
    return;
  }
  if (typeof tab !== "string") return;
  if (tab.startsWith("agent:") && tab.length > 6) {
    void preloadConversation();
    void store.loadConversation(tab.slice(6), { silent: true });
  } else if (tab.startsWith("companion-talk:") || tab.startsWith("companion:")) {
    const id = tab.startsWith("companion-talk:")
      ? tab.slice("companion-talk:".length)
      : tab.slice("companion:".length).split(":")[0];
    if (id) void store.loadCompanionMessages?.(id, { silent: true });
  }
}
