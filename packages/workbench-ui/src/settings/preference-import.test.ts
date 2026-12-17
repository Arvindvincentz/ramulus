import { expect, it } from "vitest";
import { createUiStore, defaultPrefs, exportPreferencesBundle, parsePreferencesBundle } from "../state/ui-store.ts";
import { applyPreferenceImport, canUndoImport, previewPreferences, undoPreferenceImport } from "./preference-import.ts";

it("previews only recognized changes, omits private data and restores only selected values", () => {
  const store = createUiStore(null);
  const initial = store.getState();
  const source = {
    ...defaultPrefs(),
    theme: "iris" as const,
    terminal: { ...initial.prefs.terminal, cursorBlink: !initial.prefs.terminal.cursorBlink },
  };
  const bundle = exportPreferencesBundle(source);
  const input = JSON.stringify({
    ...bundle,
    futureEnvelope: 42,
    prefs: {
      ...bundle.prefs,
      editor: { ...source.editor, wordWrap: !source.editor.wordWrap, newField: 5 },
      syncEnabled: true,
      futureFeature: 1,
      updateChannel: "beta",
      login: "not-imported",
      automation: { active: true },
    },
    browserSettings: { searchEngine: "duckduckgo", credentials: true },
  });
  const parsed = parsePreferencesBundle(input, initial.prefs, initial.browserData.settings);
  if (!parsed) throw new Error("expected a supported bundle");
  expect(parsed.skippedFields).toEqual(
    expect.arrayContaining([
      "futureEnvelope",
      "syncEnabled",
      "updateChannel",
      "editor.newField",
      "futureFeature",
      "automation",
      "login",
      "browserSettings.credentials",
    ]),
  );
  expect(parsed.prefs.syncEnabled).toBe(initial.prefs.syncEnabled);
  const preview = previewPreferences(store, "prefs.json", parsed.prefs, parsed.browserSettings, parsed.skippedFields);
  expect(preview.selected).toEqual(["appearance", "editor", "terminal", "browser"]);
  expect(JSON.stringify([...preview.changes])).not.toContain("not-imported");
  expect(store.getState().prefs).toEqual(initial.prefs);
  preview.selected = ["appearance", "terminal", "browser"];
  expect(applyPreferenceImport(store, preview)).toBe(true);
  expect(store.getState().prefs.theme).toBe("iris");
  expect(store.getState().prefs.editor).toEqual(initial.prefs.editor);
  expect(store.getState().browserData.settings.searchEngine).toBe("duckduckgo");
  expect(store.getState().prefs.terminal.cursorBlink).toBe(source.terminal.cursorBlink);
  expect(canUndoImport(store)).toBe(true);
  expect(canUndoImport(createUiStore(null))).toBe(false);
  expect(undoPreferenceImport(store)).toBe(true);
  expect(store.getState().prefs).toEqual({ ...initial.prefs, prefsUpdatedAt: expect.any(Number) });
  expect(store.getState().browserData.settings).toEqual(initial.browserData.settings);
  expect(canUndoImport(store)).toBe(false);
});

it("rejects a stale preview and preserves edits made after a successful import", () => {
  const store = createUiStore(null);
  const prefs = store.getState().prefs;
  const preview = previewPreferences(
    store,
    "host",
    { ...prefs, theme: "iris", editor: { ...prefs.editor, wordWrap: !prefs.editor.wordWrap } },
    null,
  );
  store.setState({ prefs: { ...prefs, theme: "slate" } });
  expect(applyPreferenceImport(store, preview)).toBe(false);
  expect(store.getState().prefs.editor).toEqual(prefs.editor);
  store.setState({ prefs });
  expect(applyPreferenceImport(store, preview)).toBe(true);
  store.setState({ prefs: { ...store.getState().prefs, theme: "slate" } });
  expect(undoPreferenceImport(store)).toBe(false);
  expect(store.getState().prefs.theme).toBe("slate");
  expect(store.getState().prefs.editor).toEqual(prefs.editor);
  expect(previewPreferences(store, "empty", store.getState().prefs, null).changes.size).toBe(0);
  expect(parsePreferencesBundle('{"format":"ramulus-preferences","version":2,"prefs":{}}', prefs)).toBeNull();
});
