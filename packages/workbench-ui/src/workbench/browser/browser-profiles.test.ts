import { expect, it } from "vitest";
import { browserLibrary, createUiStore, updateBrowserLibrary } from "../../state/ui-store.ts";

it("migrates the old browser library only into Default, regardless of the active profile", () => {
  const key = "test.browser.data";
  const history = [{ url: "https://example.test/", title: "Example", visitedAt: 5, visits: 1 }];
  const bookmarks = [{ url: history[0]!.url, title: "Bookmark", addedAt: 7 }];
  const old = {
    profiles: [
      { id: "default", name: "Default" },
      { id: "work", name: "Work" },
    ],
    activeProfileId: "work",
    history,
    bookmarks,
    dismissedSuggested: ["https://example.test/"],
  };
  localStorage.setItem(key, JSON.stringify({ state: { browserData: old }, version: 1 }));
  try {
    const data = createUiStore(key).getState().browserData;
    expect(data.loginGuideDismissed).toBe(false);
    expect(data.activeProfileId).toBe("work");
    expect(browserLibrary(data, "default")).toMatchObject({
      history,
      bookmarks,
      dismissedSuggested: old.dismissedSuggested,
    });
    expect(browserLibrary(data, "work")).toEqual({ history: [], bookmarks: [], dismissedSuggested: [] });
    const next = updateBrowserLibrary(data, "work", { history: [{ ...history[0]!, title: "Work" }] });
    localStorage.setItem(
      key,
      JSON.stringify({ state: { browserData: { ...next, loginGuideDismissed: true } }, version: 1 }),
    );
    const restored = createUiStore(key).getState().browserData;
    expect(restored.loginGuideDismissed).toBe(true);
    expect(browserLibrary(restored, "work").history[0]?.title).toBe("Work");
    expect(browserLibrary(updateBrowserLibrary(restored, "work", { history: [] }), "default").history).toEqual(history);
  } finally {
    localStorage.removeItem(key);
  }
});
