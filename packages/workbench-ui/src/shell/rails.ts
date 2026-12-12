// Connector rails for the Workbench tree, computed instead of patched into
// the DOM. Per row at depth ≥ 2: an elbow into the row, the trunk arriving from above, the trunk continuing
// to a later sibling, and through-guides for ancestors that still have later siblings. An expanded parent
// drops a stem or continues its own trunk when the next level shares the last visible column.

export interface Rail {
  cls: string;
  g: number;
  path: boolean;
}

const TREE_CAP = 5;

export interface AncestorGuide {
  g: number;
  path: boolean;
}

/** Shared by the Workbench sidebar and project worktree families. */
export function buildRowRails({
  d,
  hasNextSibling,
  isSelfOnPath,
  isAboveActiveSibling,
  hasExpandedChildren,
  childrenContainActive,
  ancestors,
  isRow = true,
}: {
  d: number;
  hasNextSibling: boolean;
  isSelfOnPath: boolean;
  isAboveActiveSibling: boolean;
  hasExpandedChildren: boolean;
  childrenContainActive: boolean;
  ancestors: readonly AncestorGuide[];
  isRow?: boolean;
}): Rail[] {
  const out: Rail[] = [];
  const expanded = isRow && hasExpandedChildren;
  if (d >= 2) {
    const own = Math.min(d, TREE_CAP);
    const sharedColumn = expanded && own === TREE_CAP;
    const thru = new Map<number, boolean>();
    let down = hasNextSibling || sharedColumn;
    let upPath = isSelfOnPath || isAboveActiveSibling;
    let downPath = isAboveActiveSibling || (sharedColumn && childrenContainActive);
    for (const anc of ancestors) {
      const c = Math.min(anc.g, TREE_CAP);
      if (c === own) {
        down = true;
        upPath ||= anc.path;
        downPath ||= anc.path;
      } else {
        thru.set(c, (thru.get(c) ?? false) || anc.path);
      }
    }
    for (const [c, p] of thru) out.push({ cls: "guide", g: c, path: p });
    out.push({ cls: down ? "elbow mid" : "elbow end", g: own, path: isSelfOnPath });
    out.push({ cls: `guide up${down ? "" : " end"}`, g: own, path: upPath });
    if (down) out.push({ cls: "guide tail", g: own, path: downPath });
  }
  if (d >= 1 && d < TREE_CAP && expanded) {
    out.push({ cls: "guide stem", g: d + 1, path: childrenContainActive });
  }
  return out;
}
