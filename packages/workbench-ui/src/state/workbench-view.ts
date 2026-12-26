import type { UiState, UiStore, WorkbenchView } from "./ui-store.ts";

export function workbenchView(s: UiState): WorkbenchView {
  return s.workbenchPeek ?? s.prefs.workbenchView ?? "worktrees";
}

export function chooseWorkbenchView(ui: UiStore, view: WorkbenchView, mobile = false) {
  ui.getState().set((s) => ({
    workbenchPeek: null,
    prefs: { ...s.prefs, [mobile ? "mobileWorkbenchView" : "workbenchView"]: view },
  }));
}

/** Reveal the other navigation without changing the saved choice, workspace or tabs. */
export function locateConversation(ui: UiStore, sheet: boolean) {
  ui.getState().set((s) => ({
    workbenchPeek: s.workbenchPeek ? null : workbenchView(s) === "threads" ? "worktrees" : "threads",
    ...(sheet ? { sheet: true, rightSheet: false } : { left: true, dockPriority: "left" as const }),
  }));
}

export function showThreadTitle(tabs: readonly string[], multi: boolean, view: WorkbenchView) {
  return view === "threads" && !multi && tabs.length > 0 && tabs.every((tab) => tab.startsWith("agent:"));
}
