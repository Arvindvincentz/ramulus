import { describe, expect, it } from "vitest";
import { sharedWindowKey, windowStorageKey } from "../windows.ts";
import { createUiStore, extractSyncedPrefs } from "./ui-store.ts";
import { chooseWorkbenchView, locateConversation, showThreadTitle, workbenchView } from "./workbench-view.ts";

describe("workbench view choice", () => {
  it("starts with threads, saves explicit choices and never saves a reveal", () => {
    const key = "test.ramulus.workbench.view";
    const ui = createUiStore(key);
    try {
      expect(ui.getState().prefs.workbenchView).toBeNull();
      expect(workbenchView(ui.getState())).toBe("threads");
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
        expect(workbenchView(invalid.getState())).toBe("threads");
        expect(invalid.getState().threadSort).toBe("recent");
      } finally {
        invalid.dispose();
      }
    } finally {
      ui.dispose();
      localStorage.removeItem(key);
    }
  });

  it("shares the device choice across windows, without sharing reveals or syncing with the Host", () => {
    const main = windowStorageKey();
    const child = windowStorageKey("other");
    localStorage.setItem(main, JSON.stringify({ state: { prefs: { workbenchView: "worktrees" } } }));
    localStorage.setItem(sharedWindowKey, JSON.stringify({ state: { prefs: { locale: "en" } } }));
    const open = (key: string) => createUiStore(key, { desktopWindow: true });
    const notify = () =>
      window.dispatchEvent(
        new StorageEvent("storage", { key: sharedWindowKey, newValue: localStorage.getItem(sharedWindowKey) }),
      );
    const second = open(child);
    const first = open(main);
    try {
      expect(workbenchView(second.getState())).toBe("worktrees");
      expect(extractSyncedPrefs(first.getState().prefs).data).not.toHaveProperty("workbenchView");
      locateConversation(first, false);
      expect(first.getState().workbenchPeek).toBeNull();
      chooseWorkbenchView(first, "threads");
      first.flush?.();
      notify();
      expect(workbenchView(second.getState())).toBe("threads");
      locateConversation(second, false);
      expect(workbenchView(first.getState())).toBe("threads");
      chooseWorkbenchView(first, "worktrees");
      first.flush?.();
      notify();
      expect(second.getState().workbenchPeek).toBeNull();
      expect(workbenchView(second.getState())).toBe("worktrees");
      const restored = open(child);
      expect(workbenchView(restored.getState())).toBe("worktrees");
      restored.dispose();
    } finally {
      first.dispose();
      second.dispose();
      for (const key of [main, child, sharedWindowKey]) localStorage.removeItem(key);
    }
  });

  it("adopts the old phone choice once without applying the old phone default to a desktop", () => {
    const key = "test.ramulus.view.migrate";
    const legacy = JSON.stringify({ state: { prefs: { workbenchView: null, mobileWorkbenchView: "worktrees" } } });
    const width = window.innerWidth;
    const load = (w: number) => {
      Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: w });
      const ui = createUiStore(key);
      try {
        return workbenchView(ui.getState());
      } finally {
        ui.dispose();
      }
    };
    try {
      localStorage.setItem(key, legacy);
      expect(load(390)).toBe("worktrees");
      expect(load(1180)).toBe("worktrees");
      localStorage.setItem(key, legacy);
      expect(load(1440)).toBe("threads");
      expect(load(390)).toBe("threads");
      localStorage.setItem(
        key,
        JSON.stringify({ state: { prefs: { workbenchView: "worktrees", mobileWorkbenchView: "threads" } } }),
      );
      expect(load(1440)).toBe("worktrees");
      expect(load(390)).toBe("worktrees");
    } finally {
      Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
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
