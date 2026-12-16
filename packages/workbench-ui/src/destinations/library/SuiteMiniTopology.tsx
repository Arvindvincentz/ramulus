import {
  type DelegationScope,
  type ExecutorId,
  type ExecutorInfo,
  inferRoleArchetype,
  type LibrarySuite,
  type RoleArchetype,
  type SuiteCategory,
  type SuitePackage,
  sortByExecutorOrder,
} from "@ramulus/core";
import type { MessageKey } from "@ramulus/i18n";
import { type RefObject, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useT } from "../../i18n.tsx";
import { ExecLogo, Icon, type IconName } from "../../icons.tsx";
import { type ComposerMemoryPrefs, resolveInitialExecutor } from "../../state/composer-memory.ts";
import { rawExecutorKey } from "../../state/permissions.ts";
import { ALL_LIBRARY_EXECUTORS, EXECUTOR_NAMES } from "./shared.tsx";

export const ROLE_ARCHETYPES: readonly RoleArchetype[] = ["planner", "scout", "builder", "critic", "chronicler"];

export const ARCHETYPE_ICON: Record<RoleArchetype, IconName> = {
  planner: "diagram",
  scout: "search",
  builder: "code",
  critic: "shield",
  chronicler: "spec",
};

export const CATEGORY_ICON: Record<SuiteCategory, IconName> = {
  delivery: "branch",
  quality: "checks",
  knowledge: "wiki",
  "multi-host": "server",
};

const KNOWN_PROFILE_TITLE_KEYS: Readonly<Record<string, MessageKey>> = {
  builder: "library.profile.title.builder",
  coordinator: "library.profile.title.coordinator",
  researcher: "library.profile.title.researcher",
  reviewer: "library.profile.title.reviewer",
  writer: "library.profile.title.writer",
};

export function profileDisplayTitle(t: ReturnType<typeof useT>, name: string): string {
  const key = KNOWN_PROFILE_TITLE_KEYS[name];
  if (!key) return name;
  const val = t(key);
  return val === key ? name : val;
}

export function worktreePolicyLabel(
  t: ReturnType<typeof useT>,
  policy: "none" | "optional" | "parallel-writes-require-worktree",
): string {
  if (policy === "none") return t("library.suite.wizard.worktree.none");
  if (policy === "optional") return t("library.suite.wizard.worktree.optional");
  return t("library.suite.wizard.worktree.parallel");
}

export function isDisconnectedBuiltInExecutor(exec: Pick<ExecutorInfo, "id" | "kind">): boolean {
  const raw = rawExecutorKey(exec.id) ?? exec.id;
  return exec.kind === "builtin" || raw === "ramulus";
}

function readinessRank(status: string | undefined): number {
  if (status === "ready") return 0;
  if (status === "partial") return 1;
  if (status === "needs-login") return 2;
  return 3;
}

export interface OrderedExecutorOption {
  id: ExecutorId;
  name: string;
  info: ExecutorInfo | undefined;
  ready: boolean;
  status: string;
}

/**
 * Returns external + custom executors (excluding disconnected built-in "ramulus"),
 * deduplicated by raw id, grouped with ready/partial executors first and ordered canonically within each tier.
 */
export function getOrderedExternalExecutors(
  executors: readonly ExecutorInfo[],
  includeCatalogFallback = false,
): OrderedExecutorOption[] {
  const bestByRaw = new Map<ExecutorId, ExecutorInfo>();
  for (const exec of executors) {
    if (isDisconnectedBuiltInExecutor(exec)) continue;
    const rawId = (rawExecutorKey(exec.id) ?? exec.id) as ExecutorId;
    const prev = bestByRaw.get(rawId);
    if (!prev || readinessRank(exec.readiness.status) < readinessRank(prev.readiness.status)) {
      bestByRaw.set(rawId, exec);
    }
  }

  const allIds = new Set<ExecutorId>(bestByRaw.keys());
  if (includeCatalogFallback) {
    for (const id of ALL_LIBRARY_EXECUTORS) {
      if (id !== ("ramulus" as ExecutorId)) allIds.add(id);
    }
  }

  const canonical = sortByExecutorOrder([...allIds].map((id) => ({ id })));
  return canonical
    .map(({ id }, idx) => {
      const info = bestByRaw.get(id);
      const status = info?.readiness.status ?? "not-installed";
      const ready = status === "ready" || status === "partial";
      return {
        id,
        name: info?.name || EXECUTOR_NAMES[id] || id,
        info,
        ready,
        status,
        rank: readinessRank(status),
        idx,
      };
    })
    .sort((a, b) => a.rank - b.rank || a.idx - b.idx)
    .map(({ id, name, info, ready, status }) => ({ id, name, info, ready, status }));
}

export function useHorizontalFade(ref: RefObject<HTMLElement | null>, deps: readonly unknown[]) {
  const [fade, setFade] = useState({ left: false, right: false });

  const sync = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    const left = el.scrollLeft > 2;
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 2;
    setFade((prev) => (prev.left === left && prev.right === right ? prev : { left, right }));
  }, [ref]);

  useLayoutEffect(() => {
    sync();
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref, sync, ...deps]);

  return { fade, onScroll: sync };
}

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not(:disabled)",
  "input:not(:disabled)",
  "select:not(:disabled)",
  "textarea:not(:disabled)",
  "summary",
  '[tabindex]:not([tabindex="-1"])',
].join(", ");

/**
 * Manages modal dialog keyboard focus: focuses the sheet on open, traps Tab/Shift+Tab inside,
 * dismisses on Escape when no nested overlay is active, and restores focus to the trigger on close.
 */
export function useDialogFocusTrap(
  active: boolean,
  containerRef: RefObject<HTMLElement | null>,
  onEscape: () => void,
  isBlocked: () => boolean,
) {
  const onEscapeRef = useRef(onEscape);
  onEscapeRef.current = onEscape;
  const isBlockedRef = useRef(isBlocked);
  isBlockedRef.current = isBlocked;
  const prevFocusRef = useRef<HTMLElement | null>(null);
  const wasActiveRef = useRef(false);

  useEffect(() => {
    if (!active) {
      if (wasActiveRef.current) {
        wasActiveRef.current = false;
        const prev = prevFocusRef.current;
        prevFocusRef.current = null;
        if (prev?.isConnected) {
          prev.focus({ preventScroll: true });
        }
      }
      return;
    }

    wasActiveRef.current = true;
    prevFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;

    const container = containerRef.current;
    if (container) {
      const firstFocusable = container.querySelector<HTMLElement>(FOCUSABLE_SELECTOR);
      (firstFocusable ?? container).focus({ preventScroll: true });
    }

    const onKeyDown = (e: KeyboardEvent) => {
      if (isBlockedRef.current()) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onEscapeRef.current();
        return;
      }
      if (e.key !== "Tab") return;
      const root = containerRef.current;
      if (!root) return;
      const focusables = [...root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)].filter(
        (el) => el.offsetParent !== null || el === document.activeElement,
      );
      if (focusables.length === 0) {
        e.preventDefault();
        root.focus({ preventScroll: true });
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const cur = document.activeElement;
      if (e.shiftKey) {
        if (!root.contains(cur) || cur === first || cur === root) {
          e.preventDefault();
          last?.focus({ preventScroll: true });
        }
      } else if (!root.contains(cur) || cur === last) {
        e.preventDefault();
        first?.focus({ preventScroll: true });
      }
    };

    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [active, containerRef]);

  useEffect(
    () => () => {
      if (wasActiveRef.current) {
        wasActiveRef.current = false;
        const prev = prevFocusRef.current;
        prevFocusRef.current = null;
        if (prev?.isConnected) {
          prev.focus({ preventScroll: true });
        }
      }
    },
    [],
  );
}

export const inferArchetype = inferRoleArchetype;

/** Derives the preview parent executor from workspace/composer defaults rather than an arbitrary agent list entry. */
export function resolvePreviewParentExecutor(opts: {
  executors: readonly ExecutorInfo[];
  composerMemory?: ComposerMemoryPrefs | null | undefined;
  workspaceId?: string | null | undefined;
}): ExecutorId | null {
  const external = opts.executors.filter((e) => !isDisconnectedBuiltInExecutor(e));
  if (opts.composerMemory && external.length > 0) {
    const resolved = resolveInitialExecutor({
      prefs: opts.composerMemory,
      executors: external,
      workspaceId: opts.workspaceId ?? null,
    });
    if (resolved.executor) {
      return (rawExecutorKey(resolved.executor.id) ?? resolved.executor.id) as ExecutorId;
    }
  }
  const externalReady = getOrderedExternalExecutors(opts.executors).find((e) => e.ready);
  return externalReady?.id ?? null;
}

export interface TopoRolePreview {
  role: string;
  description?: string | undefined;
  archetype?: RoleArchetype | null | undefined;
  resolvedExecutor?: ExecutorId | null | undefined;
  heterogeneousWith?: string | null | undefined;
  degradedReason?: string | null | undefined;
  access?: string | undefined;
}

interface TopoNode {
  name: string;
  archetype: RoleArchetype;
  isEntry: boolean;
  hasHumanAcceptanceGate: boolean;
  hasAutoAcceptanceGate: boolean;
  isHumanDelegationTarget: boolean;
  isCrossHostTarget: boolean;
  layer: number;
  x: number;
  y: number;
}

interface TopoEdge {
  key: string;
  from: TopoNode;
  to: TopoNode;
  scope: DelegationScope;
  gated: boolean;
  humanGated: boolean;
  isSkip: boolean;
  isBack: boolean;
  d: string;
  badgeX: number;
  badgeY: number;
}

interface Point {
  x: number;
  y: number;
}

const NODE_W = 216;
const NODE_H = 52;
const LAYER_GAP = 54;
const ROW_GAP = 10;
const GROUP_GAP = 12;
const PAD_X = 12;
const PAD_Y = 18;
const SKIP_LANE_STEP = 14;
const BACK_ARC_BASE = 28;
const BACK_ARC_STEP = 10;

function cubicAt(p0: Point, p1: Point, p2: Point, p3: Point, t: number): Point {
  const mt = 1 - t;
  const mt2 = mt * mt;
  const t2 = t * t;
  return {
    x: mt2 * mt * p0.x + 3 * mt2 * t * p1.x + 3 * mt * t2 * p2.x + t2 * t * p3.x,
    y: mt2 * mt * p0.y + 3 * mt2 * t * p1.y + 3 * mt * t2 * p2.y + t2 * t * p3.y,
  };
}

function resolvePrimaryScope(allowedScopes: readonly DelegationScope[], targetName: string): DelegationScope {
  if (allowedScopes[0] === "cross-host" || targetName.toLowerCase().includes("remote")) {
    return "cross-host";
  }
  if (allowedScopes[0] === "sibling-worktree") {
    return "sibling-worktree";
  }
  return allowedScopes[0] ?? "same-workspace";
}

function computeTopologyLayout(
  orchestration: SuitePackage["orchestration"] | LibrarySuite["orchestration"],
  profiles: readonly { name: string; archetype?: RoleArchetype | undefined }[],
) {
  const profileMap = new Map<string, RoleArchetype>();
  const orderedNames: string[] = [];
  const addRole = (name: string, explicit?: RoleArchetype) => {
    if (!name) return;
    if (!profileMap.has(name)) {
      profileMap.set(name, inferArchetype(name, explicit));
      orderedNames.push(name);
    } else if (explicit) {
      profileMap.set(name, explicit);
    }
  };

  if (orchestration.entryProfile) {
    const entryProf = profiles.find((p) => p.name === orchestration.entryProfile);
    addRole(orchestration.entryProfile, entryProf?.archetype);
  }
  for (const p of profiles) addRole(p.name, p.archetype);
  for (const rule of orchestration.delegationRules) {
    addRole(rule.fromProfile);
    for (const to of rule.toProfiles) addRole(to);
  }
  for (const gate of orchestration.acceptanceGates ?? []) {
    if (gate.requiredProfile) addRole(gate.requiredProfile);
  }

  const humanAcceptanceRoles = new Set<string>();
  const autoAcceptanceRoles = new Set<string>();
  for (const gate of orchestration.acceptanceGates ?? []) {
    if (!gate.requiredProfile) continue;
    if (gate.humanApprovalRequired) humanAcceptanceRoles.add(gate.requiredProfile);
    else autoAcceptanceRoles.add(gate.requiredProfile);
  }

  const humanDelegationTargets = new Set<string>();
  const crossHostTargets = new Set<string>();
  const rawEdges: Array<{
    key: string;
    from: string;
    to: string;
    scope: DelegationScope;
    gated: boolean;
    humanGated: boolean;
  }> = [];
  const seenEdge = new Set<string>();

  for (const rule of orchestration.delegationRules) {
    for (const toName of rule.toProfiles) {
      if (!rule.fromProfile || !toName || rule.fromProfile === toName) continue;
      const key = `${rule.fromProfile}->${toName}`;
      if (seenEdge.has(key)) continue;
      seenEdge.add(key);
      const scope = resolvePrimaryScope(rule.allowedScopes, toName);
      const humanGated = rule.defaultGate === "human";
      const gated = rule.defaultGate !== "auto";
      if (humanGated) humanDelegationTargets.add(toName);
      if (scope === "cross-host") crossHostTargets.add(toName);
      rawEdges.push({ key, from: rule.fromProfile, to: toName, scope, gated, humanGated });
    }
  }

  const entry = orchestration.entryProfile || orderedNames[0] || "";
  const adj = new Map<string, string[]>();
  const incoming = new Map<string, string[]>();
  for (const e of rawEdges) {
    const out = adj.get(e.from) ?? [];
    out.push(e.to);
    adj.set(e.from, out);
    const inc = incoming.get(e.to) ?? [];
    inc.push(e.from);
    incoming.set(e.to, inc);
  }

  // Step 1: Identify back-edges via DFS from entry so layering runs on a guaranteed acyclic DAG
  const visited = new Set<string>();
  const onStack = new Set<string>();
  const backEdgeKeys = new Set<string>();
  const dfsCycle = (u: string) => {
    visited.add(u);
    onStack.add(u);
    for (const v of adj.get(u) ?? []) {
      if (onStack.has(v)) {
        backEdgeKeys.add(`${u}->${v}`);
      } else if (!visited.has(v)) {
        dfsCycle(v);
      }
    }
    onStack.delete(u);
  };
  if (entry) dfsCycle(entry);
  for (const name of orderedNames) {
    if (!visited.has(name)) dfsCycle(name);
  }

  // Step 2: True longest-path DAG layering (cycle-free)
  const layers = new Map<string, number>();
  if (entry) layers.set(entry, 0);
  const maxPasses = Math.max(1, orderedNames.length);
  for (let pass = 0; pass < maxPasses; pass++) {
    let changed = false;
    for (const e of rawEdges) {
      if (backEdgeKeys.has(e.key) || e.to === entry) continue;
      const fromL = layers.get(e.from);
      if (fromL === undefined) continue;
      const nextL = fromL + 1;
      const curL = layers.get(e.to);
      if (curL === undefined || nextL > curL) {
        layers.set(e.to, nextL);
        changed = true;
      }
    }
    if (!changed) break;
  }
  for (const name of orderedNames) {
    if (!layers.has(name)) layers.set(name, name === entry ? 0 : 1);
  }

  let maxLayer = 0;
  const byLayer = new Map<number, string[]>();
  for (const name of orderedNames) {
    const l = layers.get(name) ?? 0;
    maxLayer = Math.max(maxLayer, l);
    const bucket = byLayer.get(l) ?? [];
    bucket.push(name);
    byLayer.set(l, bucket);
  }

  // Step 3: Crossing-minimizing & semantically grouped row ordering within each layer
  if (maxLayer === 1) {
    const layer1 = byLayer.get(1);
    if (layer1 && layer1.length > 1) {
      const rank = (name: string) => {
        if (humanDelegationTargets.has(name)) return 2;
        if (crossHostTargets.has(name)) return 1;
        return 0;
      };
      const originalIndex = new Map(layer1.map((n, i) => [n, i]));
      layer1.sort((a, b) => rank(a) - rank(b) || (originalIndex.get(a) ?? 0) - (originalIndex.get(b) ?? 0));
    }
  } else if (maxLayer >= 2) {
    for (let l = 1; l < maxLayer; l++) {
      const bucket = byLayer.get(l);
      if (!bucket || bucket.length <= 2) continue;
      const originalIndex = new Map(bucket.map((n, i) => [n, i]));
      const feedsNext = (name: string) => (adj.get(name) ?? []).some((t) => (layers.get(t) ?? 0) > l);
      bucket.sort(
        (a, b) =>
          Number(feedsNext(a)) - Number(feedsNext(b)) || (originalIndex.get(a) ?? 0) - (originalIndex.get(b) ?? 0),
      );
    }
  }

  // Compute each column's exact height (accounting for subtle group gaps in hub-spoke layouts)
  const colOffsets = new Map<number, number[]>();
  const colHeights = new Map<number, number>();
  let maxColH = NODE_H;

  for (let l = 0; l <= maxLayer; l++) {
    const bucket = byLayer.get(l) ?? [];
    const ys: number[] = [];
    let y = 0;
    for (let i = 0; i < bucket.length; i++) {
      if (i > 0) {
        const prev = bucket[i - 1] ?? "";
        const cur = bucket[i] ?? "";
        const groupBreak =
          maxLayer === 1 && l === 1 && !humanDelegationTargets.has(prev) && humanDelegationTargets.has(cur);
        y += ROW_GAP + (groupBreak ? GROUP_GAP : 0);
      }
      ys.push(y);
      y += NODE_H;
    }
    const h = bucket.length > 0 ? y : NODE_H;
    colOffsets.set(l, ys);
    colHeights.set(l, h);
    maxColH = Math.max(maxColH, h);
  }

  // First pass: position nodes relative to y=0 so we can count exact top/bottom skip lanes and back arcs
  const nodeMap = new Map<string, TopoNode>();
  for (let l = 0; l <= maxLayer; l++) {
    const bucket = byLayer.get(l) ?? [];
    const colH = colHeights.get(l) ?? NODE_H;
    const ys = colOffsets.get(l) ?? [];
    let startY = (maxColH - colH) / 2;
    if (l >= 2 && bucket.length > 0) {
      const feederYs: number[] = [];
      for (const name of bucket) {
        for (const src of incoming.get(name) ?? []) {
          const srcNode = nodeMap.get(src);
          if (srcNode && srcNode.layer === l - 1) {
            feederYs.push(srcNode.y + NODE_H / 2);
          }
        }
      }
      if (feederYs.length > 0) {
        const avgFeederY = feederYs.reduce((a, b) => a + b, 0) / feederYs.length;
        startY = Math.max(0, Math.min(maxColH - colH, avgFeederY - colH / 2));
      }
    }

    const x = PAD_X + l * (NODE_W + LAYER_GAP);
    bucket.forEach((name, idx) => {
      const y = startY + (ys[idx] ?? 0);
      nodeMap.set(name, {
        name,
        archetype: profileMap.get(name) ?? "builder",
        isEntry: name === entry,
        hasHumanAcceptanceGate: humanAcceptanceRoles.has(name),
        hasAutoAcceptanceGate: autoAcceptanceRoles.has(name),
        isHumanDelegationTarget: humanDelegationTargets.has(name),
        isCrossHostTarget: crossHostTargets.has(name),
        layer: l,
        x,
        y,
      });
    });
  }

  const relNodes = [...nodeMap.values()];
  const relMinY = relNodes.length > 0 ? Math.min(...relNodes.map((n) => n.y)) : 0;
  const relMaxBottomY = relNodes.length > 0 ? Math.max(...relNodes.map((n) => n.y + NODE_H)) : NODE_H;
  const relMidY = (relMinY + relMaxBottomY) / 2;

  let topSkipCount = 0;
  let bottomSkipCount = 0;
  let backEdgeCount = 0;
  for (const raw of rawEdges) {
    const fromNode = nodeMap.get(raw.from);
    const toNode = nodeMap.get(raw.to);
    if (!fromNode || !toNode) continue;
    if (toNode.layer - fromNode.layer > 1) {
      if (toNode.y + NODE_H / 2 >= relMidY) bottomSkipCount++;
      else topSkipCount++;
    } else if (toNode.layer <= fromNode.layer) {
      backEdgeCount++;
    }
  }

  const topLanePad = topSkipCount > 0 ? 28 + (topSkipCount - 1) * SKIP_LANE_STEP : 0;
  const bottomLanePad = bottomSkipCount > 0 ? 34 + (bottomSkipCount - 1) * SKIP_LANE_STEP : 0;
  const yShift = PAD_Y + topLanePad;
  for (const node of nodeMap.values()) {
    node.y += yShift;
  }

  const totalH = Math.max(120, PAD_Y * 2 + topLanePad + bottomLanePad + maxColH);
  const baseTotalW = Math.max(260, PAD_X * 2 + (maxLayer + 1) * NODE_W + maxLayer * LAYER_GAP);

  // Step 4: Distribute outgoing & incoming port Y coordinates smoothly so edges fan cleanly
  const outSorted = new Map<string, typeof rawEdges>();
  const inSorted = new Map<string, typeof rawEdges>();
  for (const e of rawEdges) {
    if (!nodeMap.has(e.from) || !nodeMap.has(e.to)) continue;
    const oList = outSorted.get(e.from) ?? [];
    oList.push(e);
    outSorted.set(e.from, oList);
    const iList = inSorted.get(e.to) ?? [];
    iList.push(e);
    inSorted.set(e.to, iList);
  }
  for (const list of outSorted.values()) {
    list.sort((a, b) => (nodeMap.get(a.to)?.y ?? 0) - (nodeMap.get(b.to)?.y ?? 0));
  }
  for (const list of inSorted.values()) {
    list.sort((a, b) => (nodeMap.get(a.from)?.y ?? 0) - (nodeMap.get(b.from)?.y ?? 0));
  }

  const portY = (node: TopoNode, idx: number, total: number): number => {
    if (total <= 1) return node.y + NODE_H / 2;
    const pad = 12;
    const span = NODE_H - pad * 2;
    return node.y + pad + (span * idx) / (total - 1);
  };

  // Compute exact outer routing channels for skip-layer edges
  const shiftedNodes = [...nodeMap.values()];
  const minNodeY = shiftedNodes.length > 0 ? Math.min(...shiftedNodes.map((n) => n.y)) : PAD_Y;
  const maxNodeBottomY = shiftedNodes.length > 0 ? Math.max(...shiftedNodes.map((n) => n.y + NODE_H)) : PAD_Y + NODE_H;
  const midCanvasY = (minNodeY + maxNodeBottomY) / 2;

  const placedBadges: Point[] = [];
  const edges: TopoEdge[] = [];
  let topSkipIndex = 0;
  let bottomSkipIndex = 0;
  let backArcIndex = 0;
  let maxArcRightX = baseTotalW - PAD_X;

  for (const raw of rawEdges) {
    const fromNode = nodeMap.get(raw.from);
    const toNode = nodeMap.get(raw.to);
    if (!fromNode || !toNode) continue;

    const outList = outSorted.get(raw.from) ?? [raw];
    const inList = inSorted.get(raw.to) ?? [raw];
    const outIdx = Math.max(0, outList.indexOf(raw));
    const inIdx = Math.max(0, inList.indexOf(raw));

    const isSkip = toNode.layer - fromNode.layer > 1;
    const isBack = toNode.layer <= fromNode.layer;

    let p0: Point;
    let p1: Point;
    let p2: Point;
    let p3: Point;

    if (isSkip) {
      const useBottom = toNode.y + NODE_H / 2 >= midCanvasY;
      const laneIdx = useBottom ? bottomSkipIndex++ : topSkipIndex++;
      const laneY = useBottom
        ? maxNodeBottomY + 20 + laneIdx * SKIP_LANE_STEP
        : minNodeY - 20 - laneIdx * SKIP_LANE_STEP;
      const staggerX = (laneIdx % 3) * 14 - 7;
      p0 = { x: fromNode.x + NODE_W * 0.54 + staggerX, y: useBottom ? fromNode.y + NODE_H : fromNode.y };
      p3 = { x: toNode.x + NODE_W * 0.46 + staggerX, y: useBottom ? toNode.y + NODE_H : toNode.y };
      p1 = { x: p0.x, y: laneY };
      p2 = { x: p3.x, y: laneY };
    } else if (isBack) {
      const goingDown = toNode.y >= fromNode.y;
      const arcPad = BACK_ARC_BASE + backArcIndex++ * BACK_ARC_STEP;
      const anchorX = Math.max(fromNode.x + NODE_W, toNode.x + NODE_W);
      p0 = { x: fromNode.x + NODE_W, y: fromNode.y + (goingDown ? NODE_H - 12 : 12) };
      p3 = { x: toNode.x + NODE_W, y: toNode.y + (goingDown ? 12 : NODE_H - 12) };
      p1 = { x: anchorX + arcPad, y: p0.y };
      p2 = { x: anchorX + arcPad, y: p3.y };
      // Exact cubic Bezier peak right reach for symmetric horizontal handles is anchorX + 0.75 * arcPad
      maxArcRightX = Math.max(maxArcRightX, anchorX + arcPad + 12);
    } else {
      p0 = { x: fromNode.x + NODE_W, y: portY(fromNode, outIdx, outList.length) };
      p3 = { x: toNode.x, y: portY(toNode, inIdx, inList.length) };
      const dx = Math.max(28, (p3.x - p0.x) * 0.52);
      p1 = { x: p0.x + dx, y: p0.y };
      p2 = { x: p3.x - dx, y: p3.y };
    }

    const d = `M ${p0.x.toFixed(1)} ${p0.y.toFixed(1)} C ${p1.x.toFixed(1)} ${p1.y.toFixed(1)}, ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}, ${p3.x.toFixed(1)} ${p3.y.toFixed(1)}`;

    let badgePt = cubicAt(p0, p1, p2, p3, 0.5);
    if (raw.gated) {
      const candidateTs = [0.5, 0.58, 0.42, 0.66, 0.34, 0.72, 0.28];
      for (const tVal of candidateTs) {
        const pt = cubicAt(p0, p1, p2, p3, tVal);
        const collides = placedBadges.some((b) => Math.hypot(b.x - pt.x, b.y - pt.y) < 24);
        if (!collides) {
          badgePt = pt;
          break;
        }
      }
      placedBadges.push(badgePt);
      if (isBack) {
        maxArcRightX = Math.max(maxArcRightX, badgePt.x + 16);
      }
    }

    edges.push({
      key: raw.key,
      from: fromNode,
      to: toNode,
      scope: raw.scope,
      gated: raw.gated,
      humanGated: raw.humanGated,
      isSkip,
      isBack,
      d,
      badgeX: badgePt.x,
      badgeY: badgePt.y,
    });
  }

  const totalW = backEdgeCount > 0 ? Math.max(baseTotalW, Math.ceil(maxArcRightX + PAD_X)) : baseTotalW;

  return {
    nodes: [...nodeMap.values()],
    edges,
    width: totalW,
    height: totalH,
    hasCrossHost: edges.some((e) => e.scope === "cross-host"),
    hasHumanGate: edges.some((e) => e.humanGated) || [...nodeMap.values()].some((n) => n.hasHumanAcceptanceGate),
  };
}

function isCoarsePointerDevice(): boolean {
  return typeof window !== "undefined" && Boolean(window.matchMedia?.("(pointer: coarse)")?.matches);
}

export function SuiteMiniTopology({
  orchestration,
  profiles,
  rolePreviews,
  selectedRole,
  onSelectRole,
  onOverrideRole,
}: {
  orchestration: SuitePackage["orchestration"] | LibrarySuite["orchestration"];
  profiles: readonly { name: string; archetype?: RoleArchetype | undefined }[];
  rolePreviews?: readonly TopoRolePreview[] | undefined;
  selectedRole?: string | null;
  onSelectRole?: (role: string) => void;
  onOverrideRole?: ((anchor: HTMLElement, role: string) => void) | undefined;
}) {
  const t = useT();
  const markerBaseId = useId().replace(/:/g, "");
  const stageRef = useRef<HTMLDivElement>(null);
  const lastTouchAtRef = useRef(0);
  const [stageW, setStageW] = useState(0);
  const [userFitChoice, setUserFitChoice] = useState<"fit" | "actual" | null>(null);
  const [hoveredRole, setHoveredRole] = useState<string | null>(null);

  const layout = useMemo(() => computeTopologyLayout(orchestration, profiles), [orchestration, profiles]);

  const previewByRole = useMemo(() => {
    const map = new Map<string, TopoRolePreview>();
    for (const r of rolePreviews ?? []) map.set(r.role, r);
    return map;
  }, [rolePreviews]);

  useLayoutEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const measure = () => setStageW(el.clientWidth);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const naturalFitScale = stageW > 24 ? Math.min(1, (stageW - 4) / layout.width) : 1;
  const needsFitToggle = naturalFitScale < 0.96;
  // Default to readable 100% horizontal-scroll view when fit scale would shrink labels below legibility (< 0.78)
  const effectiveFitMode: "fit" | "actual" = userFitChoice ?? (naturalFitScale < 0.78 ? "actual" : "fit");
  const activeScale = effectiveFitMode === "fit" ? naturalFitScale : 1;
  const isScrollable = effectiveFitMode === "actual" && needsFitToggle;

  const { fade: stageFade, onScroll: onStageScroll } = useHorizontalFade(stageRef, [
    stageW,
    layout.width,
    effectiveFitMode,
  ]);

  const spotlightRole = hoveredRole ?? selectedRole ?? null;
  const connected = useMemo(() => {
    const edgeKeys = new Set<string>();
    const nodeNames = new Set<string>();
    const targets: string[] = [];
    const sources: string[] = [];
    if (!spotlightRole) return { edgeKeys, nodeNames, targets, sources };
    nodeNames.add(spotlightRole);
    for (const edge of layout.edges) {
      if (edge.from.name === spotlightRole) {
        edgeKeys.add(edge.key);
        nodeNames.add(edge.to.name);
        targets.push(edge.to.name);
      } else if (edge.to.name === spotlightRole) {
        edgeKeys.add(edge.key);
        nodeNames.add(edge.from.name);
        sources.push(edge.from.name);
      }
    }
    return { edgeKeys, nodeNames, targets, sources };
  }, [layout.edges, spotlightRole]);

  const focusedNode = spotlightRole ? (layout.nodes.find((n) => n.name === spotlightRole) ?? null) : null;
  const focusedPreview = focusedNode ? (previewByRole.get(focusedNode.name) ?? null) : null;
  const focusedTitle = focusedNode ? profileDisplayTitle(t, focusedNode.name) : "";
  const showFocusedSlug = Boolean(focusedNode && focusedTitle.toLowerCase() !== focusedNode.name.toLowerCase());

  const markerIdFor = (edge: TopoEdge, isLit: boolean) => {
    if (edge.gated) return `${markerBaseId}-gate`;
    if (edge.scope === "cross-host") return `${markerBaseId}-cross`;
    if (isLit) return `${markerBaseId}-active`;
    return `${markerBaseId}-default`;
  };

  const canActivateHover = () => !isCoarsePointerDevice() && Date.now() - lastTouchAtRef.current > 800;

  return (
    <section
      className="suite-topo-card"
      aria-label={t("library.suite.detail.topology")}
      data-spotlight={hoveredRole ? "true" : undefined}
      onMouseLeave={() => setHoveredRole(null)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          setHoveredRole(null);
        }
      }}
    >
      <div className="suite-topo-toolbar">
        <div className="suite-topo-legend" aria-hidden="true">
          <span className="suite-topo-leg-item">
            <i className="suite-topo-leg-line is-default" />
            <span>{t("library.suite.topo.legendDelegation")}</span>
          </span>
          {layout.hasCrossHost ? (
            <span className="suite-topo-leg-item">
              <i className="suite-topo-leg-line is-cross" />
              <span>{t("library.suite.topo.legendCrossHost")}</span>
            </span>
          ) : null}
          {layout.hasHumanGate ? (
            <span className="suite-topo-leg-item is-gate">
              <Icon name="lock" cls="xs" />
              <span>{t("library.suite.topo.legendGate")}</span>
            </span>
          ) : null}
        </div>
        <div className="suite-topo-toolbar-r">
          <span className="suite-topo-stats num">
            {t("library.suite.topo.roleStats", { roles: layout.nodes.length, edges: layout.edges.length })}
          </span>
          {needsFitToggle ? (
            <button
              type="button"
              className="suite-topo-fit-btn"
              aria-pressed={effectiveFitMode === "fit"}
              onClick={() => setUserFitChoice(effectiveFitMode === "fit" ? "actual" : "fit")}
            >
              {effectiveFitMode === "fit" ? t("library.suite.topo.actualSize") : t("library.suite.topo.fitView")}
            </button>
          ) : null}
        </div>
      </div>

      <div
        ref={stageRef}
        className={`suite-topo-stage${isScrollable ? " is-scrollable" : ""}`}
        data-fade-left={isScrollable && stageFade.left ? "true" : undefined}
        data-fade-right={isScrollable && stageFade.right ? "true" : undefined}
        onScroll={isScrollable ? onStageScroll : undefined}
      >
        <div
          className="suite-topo-frame"
          style={{
            width: `${Math.round(layout.width * activeScale)}px`,
            height: `${Math.round(layout.height * activeScale)}px`,
          }}
        >
          <div
            className="suite-topo-world"
            style={{
              width: `${layout.width}px`,
              height: `${layout.height}px`,
              transform: activeScale < 1 ? `scale(${activeScale})` : undefined,
            }}
          >
            <svg
              className="suite-topo-edges-svg"
              width={layout.width}
              height={layout.height}
              viewBox={`0 0 ${layout.width} ${layout.height}`}
              aria-hidden="true"
            >
              <defs>
                {(["default", "active", "cross", "gate"] as const).map((tone) => (
                  <marker
                    key={tone}
                    id={`${markerBaseId}-${tone}`}
                    viewBox="0 0 10 10"
                    refX="8.2"
                    refY="5"
                    markerWidth="7"
                    markerHeight="7"
                    orient="auto"
                    markerUnits="userSpaceOnUse"
                  >
                    <path
                      d="M 2 2.2 L 7.6 5 L 2 7.8"
                      fill="none"
                      className={`suite-topo-arrow is-${tone}`}
                      strokeWidth="1.65"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </marker>
                ))}
              </defs>

              {layout.edges.map((edge) => {
                const isLit = Boolean(spotlightRole && connected.edgeKeys.has(edge.key));
                const isDim = Boolean(hoveredRole && !isLit);
                return (
                  <path
                    key={edge.key}
                    className={`suite-topo-edge${isLit ? " is-lit" : ""}${isDim ? " is-dim" : ""}${edge.isSkip ? " is-skip" : ""}`}
                    data-scope={edge.scope}
                    data-gated={edge.gated ? "true" : undefined}
                    d={edge.d}
                    fill="none"
                    markerEnd={`url(#${markerIdFor(edge, isLit)})`}
                  />
                );
              })}
            </svg>

            {layout.edges
              .filter((e) => e.gated)
              .map((edge) => {
                const isLit = Boolean(spotlightRole && connected.edgeKeys.has(edge.key));
                const isDim = Boolean(hoveredRole && !isLit);
                return (
                  <span
                    key={`${edge.key}:gate`}
                    className={`suite-topo-edge-gate${edge.humanGated ? " is-human" : ""}${isLit ? " is-lit" : ""}${isDim ? " is-dim" : ""}`}
                    style={{ left: `${edge.badgeX}px`, top: `${edge.badgeY}px` }}
                    title={t(edge.humanGated ? "library.suite.detail.humanApproval" : "library.suite.detail.autoGate")}
                    aria-hidden="true"
                  >
                    <Icon name="lock" cls="xs" />
                  </span>
                );
              })}

            {layout.nodes.map((node) => {
              const isSelected = selectedRole === node.name;
              const isLit = Boolean(spotlightRole && connected.nodeNames.has(node.name));
              const isDim = Boolean(hoveredRole && !isLit);
              const preview = previewByRole.get(node.name);
              const execId = preview?.resolvedExecutor ?? null;
              const roleTitle = profileDisplayTitle(t, node.name);
              const showSlug = roleTitle.toLowerCase() !== node.name.toLowerCase();
              const archLabel = t(`library.archetype.short.${node.archetype}` as "library.archetype.short.planner");
              const fullArchLabel = t(`library.archetype.${node.archetype}` as "library.archetype.planner");
              const interactive = Boolean(onSelectRole);

              const content = (
                <>
                  <span className="suite-topo-node-tile" aria-hidden="true">
                    <Icon name={ARCHETYPE_ICON[node.archetype]} cls="xs" />
                  </span>
                  <span className="suite-topo-node-copy">
                    <span className="suite-topo-node-name-row">
                      <span className={`suite-topo-node-name ell${showSlug ? "" : " mono"}`}>{roleTitle}</span>
                      {node.isEntry ? (
                        <span className="suite-topo-entry-pill">{t("library.suite.detail.entryBadge")}</span>
                      ) : null}
                    </span>
                    <span className="suite-topo-node-sub ell">
                      {showSlug ? <span className="suite-topo-node-slug mono">{node.name}</span> : null}
                      {showSlug ? <span aria-hidden="true">·</span> : null}
                      <span>{showSlug ? archLabel : fullArchLabel}</span>
                    </span>
                  </span>
                  {execId || node.hasHumanAcceptanceGate ? (
                    <span className="suite-topo-node-trail">
                      {node.hasHumanAcceptanceGate ? (
                        <span
                          className="suite-topo-node-gate"
                          title={t("library.suite.detail.humanApproval")}
                          aria-hidden="true"
                        >
                          <Icon name="lock" cls="xs" />
                        </span>
                      ) : null}
                      {execId ? (
                        <span
                          className={`suite-topo-node-exec${preview?.heterogeneousWith ? " is-hetero" : ""}${preview?.degradedReason ? " is-warn" : ""}`}
                          title={EXECUTOR_NAMES[execId] ?? execId}
                        >
                          <ExecLogo executor={execId} />
                        </span>
                      ) : null}
                    </span>
                  ) : null}
                </>
              );

              const cls = `suite-topo-node${node.isEntry ? " is-entry" : ""}${isSelected ? " is-selected" : ""}${isLit ? " is-lit" : ""}${isDim ? " is-dim" : ""}`;
              const style = {
                left: `${node.x}px`,
                top: `${node.y}px`,
                width: `${NODE_W}px`,
                height: `${NODE_H}px`,
              };

              return (
                <button
                  key={node.name}
                  type="button"
                  className={cls}
                  data-archetype={node.archetype}
                  data-selected={isSelected ? "true" : undefined}
                  aria-pressed={interactive ? isSelected : undefined}
                  aria-label={node.name}
                  title={showSlug ? `${roleTitle} (${node.name})` : roleTitle}
                  style={style}
                  onPointerDown={(e) => {
                    if (e.pointerType === "touch") {
                      lastTouchAtRef.current = Date.now();
                      setHoveredRole(null);
                    }
                  }}
                  onPointerEnter={(e) => {
                    if (e.pointerType === "mouse") {
                      setHoveredRole(node.name);
                    }
                  }}
                  onMouseEnter={() => {
                    if (canActivateHover()) {
                      setHoveredRole(node.name);
                    }
                  }}
                  onFocus={(e) => {
                    let focusVisible = false;
                    try {
                      focusVisible = e.currentTarget.matches(":focus-visible");
                    } catch {
                      focusVisible = false;
                    }
                    if (focusVisible && Date.now() - lastTouchAtRef.current > 800) {
                      setHoveredRole(node.name);
                    }
                  }}
                  onClick={() => {
                    if (onSelectRole) {
                      onSelectRole(node.name);
                    } else if (canActivateHover()) {
                      setHoveredRole((cur) => (cur === node.name ? null : node.name));
                    }
                  }}
                >
                  {content}
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {focusedNode ? (
        <div className="suite-topo-inspector" data-archetype={focusedNode.archetype}>
          <span className="suite-topo-ins-dot" aria-hidden="true" />
          <span className="suite-topo-ins-copy ell">
            <strong className={showFocusedSlug ? undefined : "mono"}>{focusedTitle}</strong>
            {showFocusedSlug ? <span className="suite-topo-ins-slug mono">{focusedNode.name}</span> : null}
            <span className="suite-topo-ins-sep" aria-hidden="true">
              ·
            </span>
            <span>
              {connected.targets.length > 0
                ? t("library.suite.detail.delegatesTo", {
                    targets: connected.targets.map((n) => profileDisplayTitle(t, n)).join(", "),
                  })
                : connected.sources.length > 0
                  ? t("library.suite.topo.reportsTo", {
                      sources: connected.sources.map((n) => profileDisplayTitle(t, n)).join(", "),
                    })
                  : t(`library.archetype.${focusedNode.archetype}` as "library.archetype.planner")}
            </span>
          </span>
          {focusedPreview?.resolvedExecutor ? (
            onOverrideRole ? (
              <button
                type="button"
                className="suite-topo-ins-exec is-btn"
                onClick={(e) => onOverrideRole(e.currentTarget, focusedNode.name)}
              >
                <ExecLogo executor={focusedPreview.resolvedExecutor} />
                <span>{EXECUTOR_NAMES[focusedPreview.resolvedExecutor] ?? focusedPreview.resolvedExecutor}</span>
                <Icon name="down" cls="xs" />
              </button>
            ) : (
              <span className="suite-topo-ins-exec">
                <ExecLogo executor={focusedPreview.resolvedExecutor} />
                <span>{EXECUTOR_NAMES[focusedPreview.resolvedExecutor] ?? focusedPreview.resolvedExecutor}</span>
              </span>
            )
          ) : null}
        </div>
      ) : onSelectRole ? (
        <div className="suite-topo-inspector is-idle">
          <span className="dim">{t("library.suite.topo.clickHint")}</span>
        </div>
      ) : null}
    </section>
  );
}
