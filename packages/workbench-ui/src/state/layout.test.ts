import { describe, expect, it } from "vitest";
import {
  activeKey,
  closeAllOtherTabs,
  closeOtherTabs,
  closePane,
  closeTab,
  createGroup,
  cycleFocusPane,
  dropKey,
  fitStage,
  type Group,
  mergePane,
  moveTab,
  openTab,
  panes,
  replaceKey,
  setRatio,
  splitEmptyPane,
  splitWith,
} from "./layout.ts";

let n = 1;
const id = (p: string) => `${p}${++n}`;
const fill = () => "new:ws:d";
const keys = (g: Group) => panes(g.root).map((p) => p.tabs);

describe("window group layout", () => {
  it("exposes the fitted divider stops for side-by-side, stacked and nested panes", () => {
    const group = splitEmptyPane(createGroup(["a"]), "p1", "right", id);
    const split = group.root.id;
    const wide = fitStage(setRatio(group, split, 0.68), 824, 626, new Map());
    expect(wide.limits.get(split)).toEqual({ min: 300 / 818, max: 518 / 818 });
    expect(wide.root).toMatchObject({ kind: "split", ratio: wide.limits.get(split)?.max });
    const tall = fitStage(group, 560, 820, new Map());
    expect(tall.limits.get(split)).toEqual({ min: 240 / 814, max: 574 / 814 });
    const nested = splitEmptyPane(group, "p1", "right", id);
    expect(fitStage(nested, 1000, 640, new Map()).limits.get(split)).toEqual({ min: 606 / 994, max: 694 / 994 });
    expect(fitStage(group, 560, 640, new Map()).limits.size).toBe(0);
    expect(fitStage(group, 0, 820, new Map()).limits.size).toBe(0);
  });

  it("refits nested panes while dragging and restores the saved ratio on the way back", () => {
    const pair = splitEmptyPane(createGroup(["a"]), "p1", "right", id);
    const triple = splitEmptyPane(pair, pair.focus, "right", id);
    if (triple.root.kind !== "split" || triple.root.b.kind !== "split") throw new Error("Expected three panes");
    const parent = triple.root.id;
    const group = setRatio(setRatio(triple, parent, 0.32), triple.root.b.id, 0.64);
    const layout = fitStage(group, 1289, 564, new Map());
    const stop = layout.limits.get(parent)!.max;
    const preview = layout.preview(parent, stop);
    expect(preview).toMatchObject({ b: { kind: "split", ratio: 0.5 } });
    expect(preview).toEqual(fitStage(setRatio(group, parent, stop), 1289, 564, new Map()).root);
    expect(layout.preview(parent, 0.32)).toEqual(layout.root);
    expect(group.root).toMatchObject({ ratio: 0.32, b: { ratio: 0.64 } });
  });

  it("opens after the active tab and selects an already open key", () => {
    let g = createGroup(["a", "b"]);
    g = openTab(g, "c");
    expect(keys(g)).toEqual([["a", "c", "b"]]);
    expect(activeKey(g)).toBe("c");
    g = openTab(g, "b");
    expect(activeKey(g)).toBe("b");
    expect(keys(g)).toEqual([["a", "c", "b"]]);
  });

  it("closing keeps the selected tab and an empty lone group gets the fill tab", () => {
    let g = createGroup(["a", "b", "c"]);
    g = openTab(g, "c");
    g = closeTab(g, "a", undefined, fill);
    expect(activeKey(g)).toBe("c");
    g = closeTab(closeTab(g, "b", undefined, fill), "c", undefined, fill);
    expect(keys(g)).toEqual([["new:ws:d"]]);
  });

  it("reserves an empty focused pane without touching the original tabs", () => {
    const one = splitEmptyPane(createGroup(["a"]), "p1", "right", id);
    expect(keys(one)).toEqual([["a"], []]);
    expect(one.root.kind === "split" && one.root.dir).toBe("row");
    const two = splitEmptyPane(openTab(createGroup(["a", "b"]), "b"), "p1", "down", id);
    expect(keys(two)).toEqual([["a", "b"], []]);
    expect(panes(two.root)[0]?.act).toBe(1);
    expect(two.root.kind === "split" && two.root.dir).toBe("col");
    expect(activeKey(two)).toBeNull();
    const right = openTab(one, "a");
    expect(keys(right)).toEqual([["a"], ["a"]]);
    const blank = closeTab(right, "a", right.focus, fill);
    expect(keys(blank)).toEqual([["a"], []]);
    expect(blank.focus).toBe(one.focus);
    expect(closePane(blank, blank.focus, fill).group).toEqual(createGroup(["a"]));
  });

  it("moves only the dragged instance and keeps reserved siblings, even when empty", () => {
    let g = openTab(splitEmptyPane(createGroup(["a"]), "p1", "right", id), "a");
    const right = g.focus;
    g = splitEmptyPane(g, right, "down", id);
    const bottom = g.focus;
    g = dropKey(g, "a", right, { pane: bottom, dir: "center" }, id).group;
    expect(keys(g)).toEqual([["a"], [], ["a"]]);
    g = dropKey(g, "a", bottom, { pane: "p1", dir: "right" }, id).group;
    expect(keys(g)).toEqual([["a"], ["a"], [], []]);
    expect(keys(closePane(g, right, fill).group)).toEqual([["a"], ["a"], []]);
  });

  it("merges both tab strips, keeping the survivor's selection and only one copy of shared tabs", () => {
    const left = openTab(createGroup(["a", "b"]), "b");
    const split = openTab(openTab(splitEmptyPane(left, "p1", "right", id), "c"), "a");
    expect(mergePane(split, split.focus)).toEqual({ ...left, root: { ...left.root, tabs: ["a", "b", "c"] } });
    const back = mergePane(split, "p1");
    expect(keys(back)).toEqual([["c", "a", "b"]]);
    expect(activeKey(back)).toBe("a");
    expect(mergePane(back, back.focus)).toBe(back);
  });

  it("joins a manually split pair on a last-tab drop without leaving an empty side", () => {
    const g = openTab(splitEmptyPane(createGroup(["a"]), "p1", "right", id), "b");
    const joined = dropKey(g, "b", g.focus, { pane: "p1", dir: "center", before: "a" }, id).group;
    expect(joined).toEqual(createGroup(["b", "a"]));
    expect(keys(closeTab(g, "b", g.focus))).toEqual([["a"], []]);
    const several = openTab(g, "c");
    expect(keys(dropKey(several, "c", g.focus, { pane: "p1", dir: "center" }, id).group)).toEqual([["a", "c"], ["b"]]);
  });

  it("collapses a split when a side empties and moves focus to the sibling", () => {
    let g = splitWith(createGroup(["a", "b"]), "b", "right", "p1", id);
    const right = panes(g.root)[1]?.id as string;
    g = closeTab(g, "b", right, fill);
    expect(g.root.kind).toBe("pane");
    expect(keys(g)).toEqual([["a"]]);
    expect(g.focus).toBe("p1");
  });

  it("moves tabs between groups and reorders within one", () => {
    let g = splitWith(createGroup(["a", "b", "c"]), "c", "right", "p1", id);
    const [left, right] = panes(g.root).map((p) => p.id) as [string, string];
    g = moveTab(g, "a", left, right, "c");
    expect(keys(g)).toEqual([["b"], ["a", "c"]]);
    g = moveTab(g, "c", right, right, "a");
    expect(keys(g)).toEqual([["b"], ["c", "a"]]);
    g = moveTab(g, "c", right, right, "c");
    expect(keys(g)).toEqual([["b"], ["c", "a"]]);
  });

  it("drops: centre merges, edges split, and a group cannot split off its only tab", () => {
    let g = createGroup(["a"]);
    expect(dropKey(g, "a", "p1", { pane: "p1", dir: "right" }, id).refused).toBe("last-tab");
    g = dropKey(g, "x", null, { pane: "p1", dir: "left" }, id).group;
    expect(keys(g)).toEqual([["x"], ["a"]]);
    const target = panes(g.root)[1]?.id as string;
    g = dropKey(g, "y", null, { pane: target, dir: "center", before: "a" }, id).group;
    expect(keys(g)).toEqual([["x"], ["y", "a"]]);
  });

  it("closing a group returns its keys and keeps the stage filled", () => {
    let g = splitWith(createGroup(["a", "b"]), "b", "down", "p1", id);
    const bottom = panes(g.root)[1]?.id as string;
    const r = closePane(g, bottom, fill);
    expect(r.closed).toEqual(["b"]);
    expect(keys(r.group)).toEqual([["a"]]);
    g = closePane(r.group, "p1", fill).group;
    expect(keys(g)).toEqual([["new:ws:d"]]);
  });

  it("replaces a draft key in place and clamps divider ratios", () => {
    let g = createGroup(["new:w:d1", "agent:x"]);
    g = replaceKey(g, "new:w:d1", "agent:a1");
    expect(keys(g)).toEqual([["agent:a1", "agent:x"]]);
    expect(activeKey(g)).toBe("agent:a1");
    let s = splitEmptyPane(createGroup(["a", "b"]), "p1", "right", id);
    const sid = s.root.kind === "split" ? s.root.id : "";
    s = setRatio(s, sid, 2);
    expect(s.root.kind === "split" && s.root.ratio).toBe(0.95);
  });

  it("cycles pane focus and closes other tabs in a pane", () => {
    let g = splitWith(createGroup(["a", "b", "c"]), "c", "right", "p1", id);
    const [left, right] = panes(g.root).map((p) => p.id) as [string, string];
    expect(g.focus).toBe(right);
    g = cycleFocusPane(g, -1);
    expect(g.focus).toBe(left);
    g = cycleFocusPane(g, -1);
    expect(g.focus).toBe(right);
    g = cycleFocusPane(g, 1);
    expect(g.focus).toBe(left);

    const closed = closeOtherTabs(g, left);
    expect(closed.closed).toEqual(["b"]);
    expect(keys(closed.group)).toEqual([["a"], ["c"]]);

    const allClosed = closeAllOtherTabs(g, left, "b");
    expect(allClosed.closed).toEqual(["a", "c"]);
    expect(keys(allClosed.group)).toEqual([["b"]]);
    expect(allClosed.group.focus).toBe(left);
  });
});
