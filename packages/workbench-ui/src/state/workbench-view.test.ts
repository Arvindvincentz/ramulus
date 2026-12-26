import { describe, expect, it } from "vitest";
import { createUiStore, extractSyncedPrefs } from "./ui-store.ts";
import { chooseWorkbenchView, locateConversation, showThreadTitle, workbenchView } from "./workbench-view.ts";

describe("workbench view choice", () => {
  it("keeps old windows on worktrees, saves explicit choices and never saves a reveal", () => {
    const key = "test.ramulus.workbench.view";
    const ui = createUiStore(key);
    try {
      expect(ui.getState().prefs.workbenchView).toBeNull();
      expect(workbenchView(ui.getState())).toBe("worktrees");
      chooseWorkbenchView(ui, "threads");
      const { groups, comp, ws, prefs } = ui.getState();
      expect(extractSyncedPrefs(prefs).data).not.toHaveProperty("workbenchView");
      locateConversation(ui, true);
      expect(workbenchView(ui.getState())).toBe("worktrees");
      expect(ui.getState()).toMatchObject({ sheet: true, rightSheet: false });
      expect(ui.getState().prefs).toBe(prefs);
      expect(ui.getState().groups).toBe(groups);
      expect(ui.getState().comp).toBe(comp);
      expect(ui.getState().ws).toBe(ws);
      locateConversation(ui, true);
      expect(ui.getState().workbenchPeek).toBeNull();
      locateConversation(ui, false);
      expect(ui.getState().dockPriority).toBe("left");
      ui.dispose();
      const restored = createUiStore(key);
      try {
        expect(workbenchView(restored.getState())).toBe("threads");
        expect(restored.getState().workbenchPeek).toBeNull();
        expect(restored.getState().threadSort).toBe("recent");
        expect(restored.getState().wbSort).toBe("created");
        locateConversation(restored, false);
        chooseWorkbenchView(restored, "worktrees");
        expect(restored.getState().workbenchPeek).toBeNull();
        expect(restored.getState().prefs.workbenchView).toBe("worktrees");
      } finally {
        restored.dispose();
      }
      const persisted = JSON.parse(localStorage.getItem(key) ?? "{}");
      persisted.state.prefs.workbenchView = "unknown";
      persisted.state.prefs.mobileWorkbenchView = "unknown";
      persisted.state.threadSort = "manual";
      localStorage.setItem(key, JSON.stringify(persisted));
      const invalid = createUiStore(key);
      try {
        expect(invalid.getState().prefs.workbenchView).toBeNull();
        expect(invalid.getState().prefs.mobileWorkbenchView).toBe("worktrees");
        expect(invalid.getState().threadSort).toBe("recent");
      } finally {
        invalid.dispose();
      }
    } finally {
      ui.dispose();
      localStorage.removeItem(key);
    }
  });

  it("persists the phone Hub independently from desktop and tablet", () => {
    const key = "test.ramulus.workbench.phone";
    localStorage.removeItem(key);
    let ui = createUiStore(key);
    try {
      expect(ui.getState().prefs.mobileWorkbenchView).toBe("worktrees");
      chooseWorkbenchView(ui, "worktrees");
      chooseWorkbenchView(ui, "threads", true);
      expect(workbenchView(ui.getState())).toBe("worktrees");
      expect(extractSyncedPrefs(ui.getState().prefs).data).not.toHaveProperty("mobileWorkbenchView");
      ui.dispose();
      ui = createUiStore(key);
      expect(ui.getState().prefs.mobileWorkbenchView).toBe("threads");
      expect(workbenchView(ui.getState())).toBe("worktrees");
      chooseWorkbenchView(ui, "worktrees", true);
      chooseWorkbenchView(ui, "threads");
      expect(ui.getState().prefs.mobileWorkbenchView).toBe("worktrees");
    } finally {
      ui.dispose();
      localStorage.removeItem(key);
    }
  });

  it("keeps full tabs for splits, drafts, tools and empty panes", () => {
    const tabs = ["agent:one", "agent:two"];
    expect(showThreadTitle(tabs, false, "threads")).toBe(true);
    expect(showThreadTitle(tabs, true, "threads")).toBe(false);
    expect(showThreadTitle(tabs, false, "worktrees")).toBe(false);
    expect(showThreadTitle([], false, "threads")).toBe(false);
    for (const other of ["new:draft", "file:path", "term:one", "browser:two"]) {
      expect(showThreadTitle([...tabs, other], false, "threads")).toBe(false);
    }
  });
});
