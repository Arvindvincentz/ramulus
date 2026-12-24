import { afterEach, describe, expect, it } from "vitest";
import { activeKey, createGroup, openTab, panes, splitEmptyPane } from "./layout.ts";
import { createUiStore, groupOf } from "./ui-store.ts";

const key = "ramulus.test.restore-layout";
const scope = "workbench@demo";
const other = createGroup(["file:other:notes.md"]);
const saved = { kind: "pane", id: "saved", tabs: ["agent:a", "agent:b"], act: 1 };

function restore(root: unknown, focus = "saved") {
  const state = {
    ws: "demo",
    sbw: 314,
    groups: { [scope]: { root, focus }, "workbench@other": other },
    drafts: { "new:demo:initial": "unfinished" },
  };
  localStorage.setItem(key, JSON.stringify({ state, version: 1 }));
  const store = createUiStore(key);
  try {
    const view = store.getState();
    expect(view.groups["workbench@other"]).toEqual(other);
    expect(view.drafts["new:demo:initial"]).toBe("unfinished");
    expect(view.sbw).toBe(314);
    return groupOf(view, scope, () => ["new:demo:initial"]);
  } finally {
    store.dispose();
  }
}

afterEach(() => localStorage.removeItem(key));

describe("diff layout", () => {
  it.each([
    [null, "unified"],
    [{}, "unified"],
    [{ diffLayout: "unknown" }, "unified"],
    [{ diffLayout: "split" }, "split"],
    [{ diffLayout: "unified" }, "unified"],
  ] as const)("restores editor preferences %j with layout %s", (editor, expected) => {
    if (editor) localStorage.setItem(key, JSON.stringify({ prefs: { editor } }));
    const store = createUiStore(key);
    try {
      expect(store.getState().prefs.editor.diffLayout).toBe(expected);
    } finally {
      store.dispose();
    }
  });
});

describe("saved window groups", () => {
  it.each([null, { kind: "split", a: null, b: null }, { kind: "pane", tabs: 42 }, { kind: "unknown" }])(
    "seeds only the unrecoverable workspace for %j",
    (root) => {
      expect(activeKey(restore(root))).toBe("new:demo:initial");
    },
  );

  it("collapses a damaged branch and keeps the surviving pane and selected tab", () => {
    const root = { kind: "split", a: null, b: { kind: "split", a: saved, b: {} } };
    const group = restore(root, "gone");
    expect(group).toEqual({ root: saved, focus: "saved" });
    expect(activeKey(group)).toBe("agent:b");
  });

  it("repairs duplicate IDs, invalid geometry and malformed tabs without losing the selected tab", () => {
    const a = { ...saved, tabs: [null, "agent:b", 7, "agent:c"] };
    const b = { ...saved, tabs: ["agent:d"], act: 80 };
    const group = restore({ kind: "split", dir: "bad", ratio: -2, a, b });
    expect(group.root).toMatchObject({ kind: "split", dir: "row", ratio: 0.5 });
    expect(panes(group.root).map((pane) => [pane.tabs, pane.act])).toEqual([
      [["agent:b", "agent:c"], 0],
      [["agent:d"], 0],
    ]);
    expect(new Set(panes(group.root).map((pane) => pane.id)).size).toBe(2);
    expect(activeKey(group)).toBe("agent:b");
  });

  it("preserves a valid manual split and its empty focused pane across a subsequent save", () => {
    const split = splitEmptyPane(createGroup(["agent:a"]), "p1", "down", (prefix) => `${prefix}2`);
    const restored = restore(split.root, split.focus);
    expect(restored).toEqual(split);
    const store = createUiStore(key);
    const next = openTab(restored, "agent:next");
    store.setState({ groups: { ...store.getState().groups, [scope]: next } });
    store.dispose();
    const reloaded = createUiStore(key);
    expect(reloaded.getState().groups[scope]).toEqual(next);
    reloaded.dispose();
  });

  it("keeps a shallow sibling when a corrupt split chain exceeds the safe traversal depth", () => {
    let root: unknown = null;
    for (let i = 0; i < 500; i++) root = { kind: "split", a: root, b: null };
    expect(restore({ kind: "split", a: root, b: saved }).root).toEqual(saved);
  });

  it("ignores invalid closed tabs and retired scopes in unwrapped storage", () => {
    const tab = { scope, key: "agent:a" };
    localStorage.setItem(key, JSON.stringify({ groups: { goals: other, wiki: other }, closed: [{}, null, tab] }));
    const store = createUiStore(key);
    try {
      expect(store.getState().closed).toEqual([tab]);
      expect(store.getState().groups).toEqual({});
    } finally {
      store.dispose();
    }
  });
});
