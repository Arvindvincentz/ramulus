// Window groups: a binary split tree of panes, each with an ordered tab strip.
// Pure and immutable; the UI store applies these to the persisted layout.

export interface PaneNode {
  kind: "pane";
  id: string;
  tabs: string[];
  act: number;
  /** A manually arranged pane accepts content in place and survives its last tab closing. */
  keepEmpty?: true;
  /** Created by smart opening. Explicit splits never acquire this role. */
  auxiliary?: true;
}
interface SplitNode {
  kind: "split";
  id: string;
  /** row: side by side; col: stacked. */
  dir: "row" | "col";
  ratio: number;
  a: LayoutNode;
  b: LayoutNode;
}
export type LayoutNode = PaneNode | SplitNode;
export interface Group {
  root: LayoutNode;
  focus: string;
}
export type Side = "left" | "right" | "up" | "down";
export type DropTarget = { pane: string; dir: "center"; before?: string | undefined } | { pane: string; dir: Side };
/** Supplies the tab that a lone empty group shows (the New Agent draft in Workbench), or null to stay empty. */
export type Fill = () => string | null;
export type NewId = (prefix: string) => string;

export function createGroup(tabs: string[], id = "p1"): Group {
  return { root: { kind: "pane", id, tabs: [...tabs], act: 0 }, focus: id };
}

// Persisted layouts reach recursive render and editing code. Bound corrupt chains
// during restoration and keep the other side of a split when one branch is lost.
const MAX_RESTORE_DEPTH = 128;

export function restoreGroup(raw: unknown): Group | null {
  if (!raw || typeof raw !== "object" || !("root" in raw)) return null;
  const ids = new Set<string>();
  let nextId = 0;
  function uniqueId(value: unknown): string {
    let id = typeof value === "string" ? value : "";
    while (!id || ids.has(id)) id = `restored-${++nextId}`;
    ids.add(id);
    return id;
  }

  function restoreNode(value: unknown, depth: number): LayoutNode | null {
    if (depth > MAX_RESTORE_DEPTH || !value || typeof value !== "object") return null;
    const node = value as Record<string, unknown>;
    if (node.kind === "split") {
      const a = restoreNode(node.a, depth + 1);
      const b = restoreNode(node.b, depth + 1);
      if (!a || !b) return a ?? b;
      const dir = node.dir === "col" ? "col" : "row";
      const ratio = typeof node.ratio === "number" && node.ratio > 0 && node.ratio < 1 ? node.ratio : 0.5;
      return { kind: "split", id: uniqueId(node.id), dir, ratio, a, b };
    }
    if (node.kind !== "pane" || !Array.isArray(node.tabs)) return null;
    const tabs = node.tabs.filter((tab): tab is string => typeof tab === "string" && tab.length > 0);
    if (node.tabs.length && !tabs.length && node.keepEmpty !== true) return null;
    const index = typeof node.act === "number" && Number.isInteger(node.act) ? node.act : 0;
    const selected = node.tabs[index];
    const act =
      typeof selected === "string" && selected ? tabs.indexOf(selected) : Math.max(0, Math.min(index, tabs.length - 1));
    const pane: PaneNode = { kind: "pane", id: uniqueId(node.id), tabs, act };
    if (node.keepEmpty === true) pane.keepEmpty = true;
    else if (node.auxiliary === true) pane.auxiliary = true;
    return pane;
  }

  const root = restoreNode(raw.root, 0);
  if (!root) return null;
  const leaves = panes(root);
  const focus = "focus" in raw && typeof raw.focus === "string" ? raw.focus : null;
  const focused = leaves.find((pane) => pane.id === focus) ?? leaves[0];
  return focused ? { root, focus: focused.id } : null;
}

export function panes(n: LayoutNode, out: PaneNode[] = []): PaneNode[] {
  if (n.kind === "pane") out.push(n);
  else {
    panes(n.a, out);
    panes(n.b, out);
  }
  return out;
}

export function findPane(g: Group, id: string): PaneNode | undefined {
  return panes(g.root).find((p) => p.id === id);
}

export function focusedPane(g: Group): PaneNode {
  return findPane(g, g.focus) ?? (panes(g.root)[0] as PaneNode);
}

export function activeKey(g: Group): string | null {
  const p = focusedPane(g);
  return p.tabs[p.act] ?? null;
}

/** The pane showing a key: the focused one when it has it, else the first that does. */
export function paneOfKey(g: Group, key: string): PaneNode | undefined {
  const f = focusedPane(g);
  return f.tabs.includes(key) ? f : panes(g.root).find((p) => p.tabs.includes(key));
}

export function allKeys(g: Group): string[] {
  return panes(g.root).flatMap((p) => p.tabs);
}

function mapPanes(n: LayoutNode, fn: (p: PaneNode) => PaneNode): LayoutNode {
  if (n.kind === "pane") return fn(n);
  return { ...n, a: mapPanes(n.a, fn), b: mapPanes(n.b, fn) };
}

function replaceNode(n: LayoutNode, id: string, next: LayoutNode): LayoutNode {
  if (n.id === id) return next;
  if (n.kind === "pane") return n;
  return { ...n, a: replaceNode(n.a, id, next), b: replaceNode(n.b, id, next) };
}

export function insertSubtree(group: Group, incoming: Group, target: DropTarget, allocate: NewId): Group {
  const pane = findPane(group, target.pane);
  if (!pane) throw Error("Invalid drop target");
  let focus = group.focus;
  const clone = (node: LayoutNode): LayoutNode => {
    const id = allocate(node.kind);
    if (node.kind === "split") return { ...node, id, a: clone(node.a), b: clone(node.b) };
    if (node.id === incoming.focus) focus = id;
    return { ...node, id };
  };
  const subtree = clone(incoming.root);
  const first = target.dir === "left" || target.dir === "up";
  const replacement: LayoutNode = {
    kind: "split",
    id: allocate("split"),
    dir: target.dir === "up" || target.dir === "down" ? "col" : "row",
    ratio: 0.5,
    a: first ? subtree : pane,
    b: first ? pane : subtree,
  };
  return { root: replaceNode(group.root, pane.id, replacement), focus };
}

function withPane(g: Group, id: string, fn: (p: PaneNode) => PaneNode): Group {
  return { ...g, root: mapPanes(g.root, (p) => (p.id === id ? fn(p) : p)) };
}

/** Removing a tab keeps the same tab selected: only a removal at or before the active one moves the index. */
function removeFrom(p: PaneNode, key: string): PaneNode {
  const i = p.tabs.indexOf(key);
  if (i < 0) return p;
  const tabs = p.tabs.filter((_, j) => j !== i);
  let act = i < p.act ? p.act - 1 : p.act;
  act = Math.max(0, Math.min(act, tabs.length - 1));
  return { ...p, tabs, act };
}

function parentOf(n: LayoutNode, id: string, par: SplitNode | null = null): SplitNode | null | undefined {
  if (n.kind === "pane") return n.id === id ? par : undefined;
  if (n.id === id) return par;
  return parentOf(n.a, id, n) ?? parentOf(n.b, id, n);
}

/** The nearest pane on the other side of a pane's parent split (focus moves there when it closes). */
function siblingOf(g: Group, id: string): string | null {
  const par = parentOf(g.root, id);
  if (!par) return null;
  const other = par.a.id === id ? par.b : par.a;
  return panes(other)[0]?.id ?? null;
}

/** Panes across the source's split boundaries, starting at its closest ancestor. */
export function adjacentPanes(node: LayoutNode, source: string): PaneNode[] | null {
  if (node.kind === "pane") return node.id === source ? [] : null;
  const withinA = adjacentPanes(node.a, source);
  const inner = withinA ?? adjacentPanes(node.b, source);
  if (!inner) return null;
  const near = (other: LayoutNode): PaneNode =>
    other.kind === "pane" ? other : near(other.dir === node.dir && !withinA ? other.b : other.a);
  return [...inner, near(withinA ? node.b : node.a)];
}

/** Removes spent automatic panes, fills the last group and keeps focus valid. */
export function prune(g: Group, fill?: Fill, prefer?: string | null): Group {
  const walk = (n: LayoutNode): LayoutNode => {
    if (n.kind === "pane") return n;
    const a = walk(n.a);
    const b = walk(n.b);
    if (a.kind === "pane" && !a.tabs.length && !a.keepEmpty) return b;
    if (b.kind === "pane" && !b.tabs.length && !b.keepEmpty) return a;
    return { ...n, a, b };
  };
  let root = walk(g.root);
  if (root.kind === "pane" && root.keepEmpty) {
    const { keepEmpty: _, ...single } = root;
    root = single;
  }
  if (root.kind === "pane" && !root.tabs.length && fill) {
    const key = fill();
    if (key) root = { ...root, tabs: [key], act: 0 };
  }
  const next: Group = { root, focus: g.focus };
  if (!findPane(next, next.focus)) {
    next.focus = (prefer && findPane(next, prefer)?.id) || (panes(root)[0] as PaneNode).id;
  }
  return next;
}

export function focusPane(g: Group, paneId: string): Group {
  return findPane(g, paneId) ? { ...g, focus: paneId } : g;
}

/** Moves focus to the previous (-1) or next (+1) window group in tree order, wrapping around. */
export function cycleFocusPane(g: Group, dir: -1 | 1): Group {
  const list = panes(g.root);
  if (list.length < 2) return g;
  const idx = Math.max(
    0,
    list.findIndex((p) => p.id === g.focus),
  );
  const target = list[(idx + dir + list.length) % list.length];
  return target ? { ...g, focus: target.id } : g;
}

/** Switches the active tab inside the focused pane to the previous (-1) or next (+1) tab, wrapping around. */
export function cycleActiveTab(g: Group, dir: -1 | 1): Group {
  const f = focusedPane(g);
  if (f.tabs.length < 2) return g;
  const nextAct = (f.act + dir + f.tabs.length) % f.tabs.length;
  return withPane(g, f.id, (p) => ({ ...p, act: nextAct }));
}

/** Closes every tab in `paneId` except its currently active tab (or `keepKey` when provided). */
export function closeOtherTabs(g: Group, paneId: string, keepKey?: string): { group: Group; closed: string[] } {
  const p = findPane(g, paneId);
  if (!p || p.tabs.length < 2) return { group: g, closed: [] };
  const keep = keepKey && p.tabs.includes(keepKey) ? keepKey : (p.tabs[p.act] ?? p.tabs[0]);
  if (!keep) return { group: g, closed: [] };
  const closed = p.tabs.filter((k) => k !== keep);
  return {
    group: withPane(g, p.id, () => ({ ...p, tabs: [keep], act: 0 })),
    closed,
  };
}

/** Closes every tab across all panes in `g` except `keepKey` inside `paneId`, collapsing any splits cleanly. */
export function closeAllOtherTabs(g: Group, paneId: string, keepKey?: string): { group: Group; closed: string[] } {
  const p = findPane(g, paneId) ?? focusedPane(g);
  const keep = keepKey && p.tabs.includes(keepKey) ? keepKey : (p.tabs[p.act] ?? p.tabs[0]);
  if (!keep) return { group: g, closed: [] };
  const closed: string[] = [];
  let keptOnce = false;
  for (const pane of panes(g.root)) {
    for (const key of pane.tabs) {
      if (!keptOnce && pane.id === p.id && key === keep) {
        keptOnce = true;
        continue;
      }
      closed.push(key);
    }
  }
  if (!closed.length && panes(g.root).length <= 1) return { group: g, closed: [] };
  return {
    group: { root: { kind: "pane", id: p.id, tabs: [keep], act: 0 }, focus: p.id },
    closed,
  };
}

export function selectTab(g: Group, paneId: string, key: string): Group {
  const p = findPane(g, paneId);
  if (!p || !p.tabs.includes(key)) return g;
  return { ...withPane(g, paneId, (x) => ({ ...x, act: x.tabs.indexOf(key) })), focus: paneId };
}

/** Opens a view in this pane, even when the same resource has a view in another pane. */
export function openTabInPane(g: Group, pane: PaneNode, key: string): Group {
  if (pane.tabs.includes(key)) return selectTab(g, pane.id, key);
  return withPane({ ...g, focus: pane.id }, pane.id, (p) => {
    const tabs = [...p.tabs];
    const at = p.tabs.length ? p.act + 1 : 0;
    tabs.splice(at, 0, key);
    return { ...p, tabs, act: at };
  });
}

export function openTab(g: Group, key: string): Group {
  const focused = focusedPane(g);
  const target = focused.keepEmpty ? focused : (paneOfKey(g, key) ?? focused);
  return openTabInPane(g, target, key);
}

export function closeTab(g: Group, key: string, paneId: string | undefined, fill?: Fill): Group {
  const p = paneId ? findPane(g, paneId) : paneOfKey(g, key);
  if (!p || !p.tabs.includes(key)) return g;
  const prefer = p.tabs.length === 1 ? siblingOf(g, p.id) : null;
  return prune(
    withPane(g, p.id, (x) => removeFrom(x, key)),
    fill,
    prefer,
  );
}

function insertPane(g: Group, target: PaneNode, fresh: PaneNode, side: Side, newId: NewId): Group {
  const before = side === "left" || side === "up";
  const split: SplitNode = {
    kind: "split",
    id: newId("s"),
    dir: side === "left" || side === "right" ? "row" : "col",
    ratio: 0.5,
    a: before ? fresh : target,
    b: before ? target : fresh,
  };
  return { root: replaceNode(g.root, target.id, split), focus: fresh.id };
}

/** A layout command reserves space without opening, moving or starting any content. */
export function splitEmptyPane(g: Group, paneId: string, side: Side, newId: NewId): Group {
  const target = findPane(g, paneId);
  if (!target) return g;
  return insertPane(
    g,
    { ...target, keepEmpty: true },
    { kind: "pane", id: newId("p"), tabs: [], act: 0, keepEmpty: true },
    side,
    newId,
  );
}

/** Places a view beside the target; a drag removes only the specific dragged instance. */
export function splitWith(
  g: Group,
  key: string,
  side: Side,
  targetId: string,
  newId: NewId,
  {
    fill,
    keepSource = false,
    fromId,
    auxiliary,
  }: { fill?: Fill | undefined; keepSource?: boolean; fromId?: string | null; auxiliary?: boolean } = {},
): Group {
  const target = findPane(g, targetId);
  if (!target) return g;
  const from = keepSource ? null : fromId ? findPane(g, fromId) : paneOfKey(g, key);
  const next = from && from.id !== targetId ? withPane(g, from.id, (p) => removeFrom(p, key)) : g;
  const cleanTarget = from?.id === targetId ? removeFrom(target, key) : target;
  const fresh: PaneNode = {
    kind: "pane",
    id: newId("p"),
    tabs: [key],
    act: 0,
    ...(auxiliary ? { auxiliary: true } : {}),
  };
  return prune(insertPane(next, cleanTarget, fresh, side, newId), fill);
}

/** Moves a tab to another pane (before `beforeKey`, or at the end). A key already there is just selected. */
export function moveTab(g: Group, key: string, fromId: string, toId: string, beforeKey?: string, fill?: Fill): Group {
  const from = findPane(g, fromId);
  const to = findPane(g, toId);
  if (!from || !to || !from.tabs.includes(key)) return g;
  if (fromId === toId) {
    if (beforeKey === key) return selectTab(g, fromId, key);
    const tabs = from.tabs.filter((k) => k !== key);
    const at = beforeKey === undefined ? tabs.length : Math.max(0, tabs.indexOf(beforeKey));
    tabs.splice(at, 0, key);
    return { ...withPane(g, fromId, (p) => ({ ...p, tabs, act: tabs.indexOf(key) })), focus: fromId };
  }
  let next = withPane(g, fromId, (p) => removeFrom(p, key));
  next = withPane(next, toId, (p) => {
    const dup = p.tabs.indexOf(key);
    if (dup >= 0) return { ...p, act: dup };
    const tabs = [...p.tabs];
    const at = beforeKey === undefined ? tabs.length : Math.max(0, tabs.indexOf(beforeKey));
    tabs.splice(at, 0, key);
    return { ...p, tabs, act: tabs.indexOf(key) };
  });
  return prune({ ...next, focus: toId }, fill);
}

/**
 * Drops a key (a dragged tab from `fromId`, or a sidebar row when fromId is null) onto a pane:
 * centre merges (or reorders), an edge splits. A pane cannot split off its own only tab.
 */
export function dropKey(
  g: Group,
  key: string,
  fromId: string | null,
  target: DropTarget,
  newId: NewId,
  fill?: Fill,
): { group: Group; refused?: "last-tab" } {
  const to = findPane(g, target.pane);
  if (!to) return { group: g };
  const from = fromId ? findPane(g, fromId) : undefined;
  if (fromId && !from?.tabs.includes(key)) return { group: g };
  if (target.dir !== "center") {
    if (from && from.id === to.id && to.tabs.length === 1) return { group: g, refused: "last-tab" };
    return { group: splitWith(g, key, target.dir, to.id, newId, { fill, fromId, keepSource: !fromId }) };
  }
  if (!from) {
    if (to.tabs.includes(key)) return { group: selectTab(g, to.id, key) };
    const tabs = [...to.tabs];
    const at = target.before === undefined ? tabs.length : Math.max(0, tabs.indexOf(target.before));
    tabs.splice(at, 0, key);
    return { group: { ...withPane(g, to.id, (p) => ({ ...p, tabs, act: at })), focus: to.id } };
  }
  const moved = moveTab(g, key, from.id, to.id, target.before, fill);
  // Dropping the last tab onto its populated sibling joins the pair. An explicit
  // tab close, or moving into an empty reservation, still keeps the split.
  if (
    from.keepEmpty &&
    from.id !== to.id &&
    from.tabs.length === 1 &&
    to.tabs.length &&
    g.root.kind === "split" &&
    g.root.a.kind === "pane" &&
    g.root.b.kind === "pane"
  ) {
    return { group: closePane(moved, from.id).group };
  }
  return { group: moved };
}

/** Closes a whole group. Agents keep running; the caller records the closed keys. */
export function closePane(g: Group, paneId: string, fill?: Fill): { group: Group; closed: string[] } {
  const p = findPane(g, paneId);
  if (!p) return { group: g, closed: [] };
  if (!p.tabs.length && panes(g.root).length < 2) return { group: g, closed: [] };
  const prefer = siblingOf(g, paneId);
  return {
    group: prune(
      withPane(g, paneId, (x) => ({ kind: "pane", id: x.id, tabs: [], act: 0 })),
      fill,
      prefer,
    ),
    closed: p.tabs,
  };
}

export const PANE_PAIR_WIDTH = 606;
export const STACK_HEIGHT = 740;
export type SplitLimits = { min: number; max: number };

/** Pure, reversible rendering projection. The saved tree (including every divider ratio)
 * remains authoritative for tab actions and is shown again as soon as it fits. */
export function fitStage(group: Group, width: number, height: number, lastFocus: ReadonlyMap<string, string>) {
  const folded = new Map<string, PaneNode[]>();
  const limits = new Map<string, SplitLimits>();
  const project = (node: LayoutNode, w: number, h: number): LayoutNode => {
    if (node.kind === "pane") return node;
    const vertical = node.dir === "col" || (w < PANE_PAIR_WIDTH && h >= STACK_HEIGHT);
    const span = vertical ? h : w;
    const minimum = vertical ? 240 : 300;
    const edit = activeKey(group);
    const immersive = node === group.root && w < 880 && !!edit && /^companion-(settings|studio):/.test(edit);
    if (span < 2 * minimum + 6 || immersive) {
      const leaves = panes(node);
      const shown =
        leaves.find((p) => p.id === group.focus) ??
        leaves.find((p) => p.id === lastFocus.get(node.id)) ??
        focusedPane({ root: node, focus: group.focus });
      folded.set(
        shown.id,
        leaves.filter((p) => p !== shown),
      );
      return shown;
    }
    const available = span - 6;
    const minA = !vertical && node.a.kind === "split" && node.a.dir === "row" ? PANE_PAIR_WIDTH : minimum;
    const minB = !vertical && node.b.kind === "split" && node.b.dir === "row" ? PANE_PAIR_WIDTH : minimum;
    const fits = available >= minA + minB;
    // The drag preview and the committed layout must stop at the same edge,
    // including nested splits that reserve space for two panes on one side.
    const min = fits ? minA : minimum;
    const max = available - (fits ? minB : minimum);
    limits.set(node.id, { min: min / available, max: max / available });
    const first = Math.max(min, Math.min(max, available * node.ratio));
    const a = project(node.a, vertical ? w : first, vertical ? first : h);
    const b = project(node.b, vertical ? w : available - first, vertical ? available - first : h);
    return { ...node, dir: vertical ? "col" : "row", ratio: first / available, a, b };
  };
  const root = width && height ? project(group.root, width, height) : group.root;
  // Refit from the saved ratios, so a child that hit its minimum can expand
  // again during the same drag. The preview never writes to the saved tree.
  const preview = (id: string, ratio: number): LayoutNode =>
    fitStage(setRatio(group, id, ratio), width, height, lastFocus).root;
  return { root, folded, limits, preview };
}

/** Collapse is a layout operation. Move the tabs without visiting close guards or draft stashes. */
export function mergePane(g: Group, id: string): Group {
  const source = findPane(g, id);
  const sibling = siblingOf(g, id);
  if (!source || !sibling) return g;
  const next = closePane(g, id).group;
  return withPane({ ...next, focus: sibling }, sibling, (p) => {
    const tabs = [...new Set([...p.tabs, ...source.tabs])];
    return { ...p, tabs, act: p.tabs.length ? p.act : Math.min(source.act, Math.max(0, tabs.length - 1)) };
  });
}

/** Reinsert removed views without replacing later layout or focus changes. */
export function undoTabRemoval(current: Group, before: Group, after: Group): Group {
  if (current === after) return before;
  let result = current;
  for (const original of panes(before.root)) {
    const retained = findPane(after, original.id);
    const removed = original.tabs.filter((key) => !retained?.tabs.includes(key) && !allKeys(result).includes(key));
    if (!removed.length) continue;
    const target = findPane(result, original.id);
    if (target) {
      result = withPane(result, target.id, (p) => ({ ...p, tabs: [...p.tabs, ...removed] }));
      continue;
    }
    const parent = parentOf(before.root, original.id);
    const sibling = siblingOf(before, original.id);
    const anchor = (sibling && findPane(result, sibling)) || focusedPane(result);
    if (!parent) {
      result = withPane(result, anchor.id, (p) => ({ ...p, tabs: [...p.tabs, ...removed] }));
      continue;
    }
    const restored = {
      ...original,
      tabs: removed,
      act: Math.max(0, removed.indexOf(original.tabs[original.act] ?? "")),
    };
    const split =
      parent.a.id === original.id ? { ...parent, a: restored, b: anchor } : { ...parent, a: anchor, b: restored };
    result = { ...result, root: replaceNode(result.root, anchor.id, split) };
  }
  return result;
}

export function setRatio(g: Group, splitId: string, ratio: number): Group {
  const r = Math.max(0.05, Math.min(0.95, ratio));
  const walk = (n: LayoutNode): LayoutNode =>
    n.kind === "pane" ? n : n.id === splitId ? { ...n, ratio: r } : { ...n, a: walk(n.a), b: walk(n.b) };
  return { ...g, root: walk(g.root) };
}

/** Swaps the two branches of a split node while preserving each side's proportion. */
export function swapSplitChildren(g: Group, splitId: string): Group {
  const walk = (n: LayoutNode): LayoutNode =>
    n.kind === "pane"
      ? n
      : n.id === splitId
        ? { ...n, a: n.b, b: n.a, ratio: Math.max(0.15, Math.min(0.85, 1 - n.ratio)) }
        : { ...n, a: walk(n.a), b: walk(n.b) };
  return { ...g, root: walk(g.root) };
}

export type MobileSplitView =
  | { kind: "single"; pane: PaneNode }
  | {
      kind: "pair";
      splitId: string;
      dir: "row" | "col";
      ratio: number;
      first: PaneNode;
      second: PaneNode;
    };

/**
 * Projects an arbitrary desktop split tree into at most two visible panes for mobile/compact viewports
 * without mutating or losing hidden desktop panes.
 */
export function resolveMobileSplitPair(g: Group): MobileSplitView {
  const all = panes(g.root);
  const focused = focusedPane(g);
  if (all.length < 2) return { kind: "single", pane: focused };
  const par = parentOf(g.root, focused.id);
  if (!par) return { kind: "single", pane: focused };
  const aPanes = panes(par.a);
  const bPanes = panes(par.b);
  const focusInA = aPanes.some((p) => p.id === focused.id);
  const first = focusInA ? focused : (aPanes[aPanes.length - 1] ?? all[0] ?? focused);
  const second = focusInA ? (bPanes[0] ?? all[1] ?? focused) : focused;
  if (first.id === second.id) return { kind: "single", pane: focused };
  return {
    kind: "pair",
    splitId: par.id,
    dir: par.dir,
    ratio: par.ratio,
    first,
    second,
  };
}

/**
 * Capped 2-pane split helper for mobile/compact viewports:
 * - When currently single-pane, creates a normal 2-pane split in the requested direction.
 * - When already split (2+ panes), routes the key into the requested side (`first` for up/left,
 *   `second` for down/right) or swaps the pair when dragging a pane's sole tab to the opposite side,
 *   preventing nested 3- or 4-pane fragmentation on phones.
 */
export function splitMobileAware(
  g: Group,
  key: string,
  side: Side,
  targetId: string,
  newId: NewId,
  opts: { fill?: Fill | undefined; keepSource?: boolean; fromId?: string | null } = {},
): { group: Group; refused?: "last-tab" } {
  const all = panes(g.root);
  const target = findPane(g, targetId) ?? focusedPane(g);
  const from = opts.fromId ? findPane(g, opts.fromId) : panes(g.root).find((p) => p.tabs.includes(key));

  if (all.length < 2) {
    if (!opts.keepSource && from && from.id === target.id && target.tabs.length <= 1) {
      return { group: g, refused: "last-tab" };
    }
    return {
      group: splitWith(g, key, side, target.id, newId, {
        fill: opts.fill,
        keepSource: Boolean(opts.keepSource),
        fromId: from?.id ?? null,
      }),
    };
  }

  const pair = resolveMobileSplitPair(g);
  if (pair.kind === "single") {
    return {
      group: splitWith(g, key, side, target.id, newId, {
        fill: opts.fill,
        keepSource: Boolean(opts.keepSource),
      }),
    };
  }

  const wantFirst = side === "up" || side === "left";
  const destPane = wantFirst ? pair.first : pair.second;
  const otherPane = wantFirst ? pair.second : pair.first;

  // Dragging the opposite pane's sole tab onto this side intuitively swaps the two panes.
  if (from && from.id === otherPane.id && from.tabs.length === 1 && !opts.keepSource) {
    return { group: { ...swapSplitChildren(g, pair.splitId), focus: from.id } };
  }
  if (from && from.id === destPane.id) {
    return { group: selectTab(g, destPane.id, key) };
  }
  if (from && !opts.keepSource) {
    return { group: moveTab(g, key, from.id, destPane.id, undefined, opts.fill) };
  }
  return { group: openTabInPane(g, destPane, key) };
}

/** Replaces a key in place everywhere (a draft becoming the created Agent's conversation). */
export function replaceKey(g: Group, from: string, to: string): Group {
  return {
    ...g,
    root: mapPanes(g.root, (p) => {
      if (!p.tabs.includes(from)) return p;
      const tabs: string[] = [];
      for (const k of p.tabs) {
        const next = k === from ? to : k;
        if (!tabs.includes(next)) tabs.push(next);
      }
      const act = Math.max(
        0,
        Math.min(tabs.indexOf(p.tabs[p.act] === from ? to : (p.tabs[p.act] ?? to)), tabs.length - 1),
      );
      return { ...p, tabs, act };
    }),
  };
}
