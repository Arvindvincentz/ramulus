import type { Prefs, UiState, UiStore, WorkbenchView } from "./ui-store.ts";

export function savedWorkbenchView(prefs: Prefs): WorkbenchView {
  return prefs.workbenchView ?? "threads";
}

export function workbenchView(s: UiState): WorkbenchView {
  return s.workbenchPeek ?? savedWorkbenchView(s.prefs);
}

export function chooseWorkbenchView(ui: UiStore, view: WorkbenchView) {
  ui.getState().set((s) => ({
    workbenchPeek: null,
    prefs: { ...s.prefs, workbenchView: view },
  }));
}

/** Temporarily show the current thread in its worktree, or return to the thread list. */
export function locateConversation(ui: UiStore, sheet: boolean) {
  ui.getState().set((s) => ({
    workbenchPeek: workbenchView(s) === "threads" ? "worktrees" : null,
    ...(sheet ? { sheet: true, rightSheet: false } : { left: true, dockPriority: "left" as const }),
  }));
}

export function showThreadTitle(tabs: readonly string[], multi: boolean, view: WorkbenchView) {
  return view === "threads" && !multi && tabs.length > 0 && tabs.every((tab) => tab.startsWith("agent:"));
}
