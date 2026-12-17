import {
  applySyncedPrefs,
  type BrowserSettings,
  diffSyncedPrefsData,
  extractSyncedPrefs,
  type Prefs,
  type SYNCED_PREF_KEYS,
  type UiStore,
} from "../state/ui-store.ts";

type PortableKey = (typeof SYNCED_PREF_KEYS)[number];
const groups = {
  appearance: ["theme", "darkTheme", "customThemes", "customThemeId", "darkCustomThemeId", "accentColor", "typography"],
  workspace: ["rail", "sidebarOrder", "closeTabsOnArchive"],
  composer: ["sendBusy", "composer"],
  editor: ["editor"],
  terminal: ["terminal"],
} satisfies Record<string, PortableKey[]>;
export type PreferenceGroup = keyof typeof groups | "browser";
export const groupTitles = {
  appearance: "set.appearance",
  workspace: "plans.workspace",
  composer: "set.composer.section",
  editor: "set.editor.codeSection",
  terminal: "set.term.section",
  browser: "tab.browser",
} as const;

interface Change {
  key: string;
  before: unknown;
  after: unknown;
}
export interface PreferencePreview {
  source: string;
  changes: Map<PreferenceGroup, Change[]>;
  selected: PreferenceGroup[];
  skipped: string[];
}

type Undo = {
  before: Prefs;
  after: Prefs;
  keys: PortableKey[];
  browser?: { before: BrowserSettings; after: BrowserSettings };
};
// Keep one inverse per live profile across settings navigation. Never persist it as a preference or sync it.
const undoByStore = new WeakMap<UiStore, Undo>();
export const canUndoImport = (store: UiStore) => undoByStore.has(store);
const same = (a: unknown, b: unknown) => Object.is(a, b) || JSON.stringify(a) === JSON.stringify(b);

export function previewPreferences(
  store: UiStore,
  source: string,
  incoming: Prefs,
  browserSettings: BrowserSettings | null,
  skipped: string[] = [],
): PreferencePreview {
  const { prefs, browserData } = store.getState();
  const before = extractSyncedPrefs(prefs, 0).data;
  const after = extractSyncedPrefs(incoming, 0).data;
  const patch = diffSyncedPrefsData(before, after);
  const changes = new Map<PreferenceGroup, Change[]>();
  for (const [group, keys] of Object.entries(groups)) {
    const rows = keys
      .filter((key) => Object.hasOwn(patch, key))
      .map((key) => ({ key, before: before[key], after: patch[key] }));
    if (rows.length) changes.set(group as keyof typeof groups, rows);
  }
  if (browserSettings && !same(browserData.settings, browserSettings)) {
    changes.set("browser", [{ key: "browserSettings", before: browserData.settings, after: browserSettings }]);
  }
  return { source, changes, selected: [...changes.keys()], skipped };
}

/** An edit or Host event during review invalidates the affected selection. */
export function applyPreferenceImport(store: UiStore, preview: PreferencePreview): boolean {
  const { prefs, browserData } = store.getState();
  const local = extractSyncedPrefs(prefs, 0).data;
  const patch: Record<string, unknown> = {};
  const keys: PortableKey[] = [];
  let browser: Undo["browser"];
  for (const group of preview.selected) {
    for (const { key, before, after } of preview.changes.get(group) ?? []) {
      if (group === "browser") {
        if (!same(browserData.settings, before)) return false;
        browser = { before: browserData.settings, after: after as BrowserSettings };
      } else {
        const portable = groups[group].find((k) => k === key);
        if (!portable || !same(local[portable], before)) return false;
        patch[portable] = after;
        keys.push(portable);
      }
    }
  }
  if (!keys.length && !browser) return false;
  const after = keys.length ? applySyncedPrefs(prefs, { version: 1, updatedAt: Date.now(), data: patch }) : prefs;
  store
    .getState()
    .set((s) => ({ prefs: after, ...(browser ? { browserData: { ...s.browserData, settings: browser.after } } : {}) }));
  undoByStore.set(store, { before: prefs, after, keys, ...(browser ? { browser } : {}) });
  return true;
}

export function undoPreferenceImport(store: UiStore) {
  const undo = undoByStore.get(store);
  if (!undo) return false;
  const { prefs, browserData } = store.getState();
  const unchanged = undo.keys.filter((key) => same(prefs[key], undo.after[key]));
  const restoreBrowser = undo.browser && same(browserData.settings, undo.browser.after);
  const patch = Object.fromEntries(unchanged.map((key) => [key, undo.before[key]]));
  store.getState().set((s) => ({
    ...(unchanged.length ? { prefs: { ...s.prefs, ...patch, prefsUpdatedAt: Date.now() } } : {}),
    ...(restoreBrowser && undo.browser ? { browserData: { ...s.browserData, settings: undo.browser.before } } : {}),
  }));
  undoByStore.delete(store);
  return unchanged.length === undo.keys.length && (!undo.browser || restoreBrowser);
}
