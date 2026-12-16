import type { CompanionPoseState } from "@ramulus/core";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { usePrefersReducedMotion } from "../model/use-resolved-theme.ts";
import { useTabHidden } from "../shell/context.ts";
import { observeMotionVisibility } from "../ui/motion-visibility.ts";
import { usePageHidden } from "../workbench/use-now.ts";

interface Point {
  x: number;
  y: number;
}

export interface HeadPose {
  eyes: Point;
  head: Point;
  draw?: (pose: HeadPose) => void;
  /** An illustrated blink shares the same paint pass as pointer movement. */
  advanceLids?: (time: number) => boolean;
  invalidate?: () => void;
}

const rest: Record<CompanionPoseState, Point> = {
  idle: { x: 0, y: 0 },
  listening: { x: 0, y: 0.65 },
  thinking: { x: 0.53, y: -0.65 },
  running: { x: 0.52, y: 0.38 },
  waiting: { x: -0.24, y: -0.36 },
  failed: { x: 0, y: 0.67 },
  celebrate: { x: 0, y: -0.48 },
  wave: { x: 0.25, y: -0.27 },
  sleeping: { x: 0, y: 0 },
};

// Saturate by distance, not independently on each axis. A distant composer
// just below the avatar should not send the pupils into the bottom corner.
export function gazeDirection(rect: DOMRect, point: Point): Point {
  const dx = point.x - rect.left - rect.width / 2;
  const dy = point.y - rect.top - rect.height / 2;
  const length = Math.hypot(dx, dy, rect.width * 0.48);
  return length ? { x: dx / length, y: dy / length } : rest.idle;
}

function visibleCenter(node: Element | null): Point | null {
  if (!node || node.closest('[inert], [hidden], [data-tab-hidden="true"]')) return null;
  const rect = node.getBoundingClientRect();
  if (
    !rect.width ||
    !rect.height ||
    rect.bottom <= 0 ||
    rect.right <= 0 ||
    rect.top >= window.innerHeight ||
    rect.left >= window.innerWidth
  )
    return null;
  const x = (Math.max(rect.left, 0) + Math.min(rect.right, window.innerWidth)) / 2;
  const y = (Math.max(rect.top, 0) + Math.min(rect.bottom, window.innerHeight)) / 2;
  const hit = document.elementFromPoint?.(x, y);
  return hit && !node.contains(hit) && !hit.contains(node) ? null : { x, y };
}

const work = [
  '.companion-plan-step[data-status="in_progress"]',
  '.companion-phase-row[data-phase="publishing"] .companion-typing-bubble',
  ".companion-phase-tool",
  ".companion-typing-status-btn",
  ".companion-panel-card.is-working .companion-sec-body",
];
const attention = [
  ".approval-head",
  '[data-pending-choice="true"]',
  ".companion-panel-card.is-attention",
  ".companion-typing-bubble",
];

function findTarget(id: string, pose: CompanionPoseState) {
  const focused = document.activeElement;
  if (
    (pose === "idle" || pose === "listening") &&
    focused?.closest(".companion-composer") &&
    focused.closest<HTMLElement>("[data-companion-space]")?.dataset.companionSpace === id
  ) {
    const center = visibleCenter(focused);
    const selection = document.getSelection();
    if (center && selection?.rangeCount && selection.isCollapsed && focused.contains(selection.focusNode)) {
      const caret = selection.getRangeAt(0).getBoundingClientRect?.();
      if (caret?.height) {
        const bounds = focused.getBoundingClientRect();
        const y = caret.top + caret.height / 2;
        if (caret.left >= bounds.left && caret.left <= bounds.right && y >= bounds.top && y <= bounds.bottom) {
          return { x: caret.left, y };
        }
      }
    }
    return center;
  }
  const selectors = pose === "waiting" ? attention : pose === "thinking" || pose === "running" ? work : null;
  if (!selectors) return null;
  const spaces = Array.from(document.querySelectorAll<HTMLElement>("[data-companion-space]")).filter(
    (node) => node.dataset.companionSpace === id,
  );
  for (const selector of selectors) {
    for (const space of spaces) {
      const point = visibleCenter(space.querySelector(selector));
      if (point) return point;
    }
  }
  return null;
}

// Read all avatar positions and work targets before writing any transforms.
// Otherwise the next avatar forces layout of the previous one's SVG tree.
interface GazeUpdate {
  measure: () => void;
  tick: (time: number) => void;
}

let pending = new Set<GazeUpdate>();
let processing = new Set<GazeUpdate>();
let scheduled: number | null = null;
const targets = new Map<string, Point | null>();
// On high-refresh displays coalesce input without reprojecting at 120/144 Hz.
// Keep the deadline on a 60 Hz grid, with room for rAF timestamp rounding.
const interval = 1000 / 60;
let nextFrame = 0;

function flushGaze(time: number) {
  if (time + 1 < nextFrame && time >= nextFrame - interval) {
    scheduled = requestAnimationFrame(flushGaze);
    return;
  }
  nextFrame = (nextFrame > 0 && Math.abs(time - nextFrame) < interval ? nextFrame : time) + interval;
  scheduled = null;
  const batch = pending;
  pending = processing;
  processing = batch;
  try {
    for (const task of batch) task.measure();
    for (const task of batch) task.tick(time);
  } finally {
    targets.clear();
    batch.clear();
    if (!pending.size) nextFrame = 0;
  }
}

function enqueue(task: GazeUpdate) {
  pending.add(task);
  scheduled ??= requestAnimationFrame(flushGaze);
}

function withdraw(task: GazeUpdate) {
  pending.delete(task);
  processing.delete(task);
  if (pending.size === 0 && scheduled !== null) {
    nextFrame = 0;
    cancelAnimationFrame(scheduled);
    scheduled = null;
  }
}

// A phase can move to a new tool or plan step without changing the pose.
const workListeners = new Set<(companionId: string) => void>();
export function refreshCompanionAttention(companionId: string) {
  for (const refresh of workListeners) refresh(companionId);
}

// One short, interruptible settle per change. The pupil saccade precedes the
// heavier head movement. Only input/geometry changes need a layout read.
function approach(current: Point, goal: Point, fraction: number): boolean {
  current.x += (goal.x - current.x) * fraction;
  current.y += (goal.y - current.y) * fraction;
  if (Math.abs(goal.x - current.x) + Math.abs(goal.y - current.y) > 0.002) return true;
  current.x = goal.x;
  current.y = goal.y;
  return false;
}

function findLayers(root: HTMLElement) {
  const head = root.querySelector<HTMLElement>(".companion-head-turn");
  return {
    head,
    portrait: head
      ? null
      : root.querySelector<HTMLElement>(".companion-portrait-turn, .companion-sprite-frame, .companion-custom-frame"),
    shadow: root.querySelector<HTMLElement>(".companion-layer-shadow"),
    eyes: head?.querySelector<SVGSVGElement | HTMLImageElement>(".companion-layer-eyes"),
    ears: head?.querySelectorAll<SVGSVGElement | HTMLImageElement>(
      ".companion-layer-ear-l, .companion-layer-ear-r, .companion-layer-ears",
    ),
    accessories: head?.querySelectorAll<SVGSVGElement | HTMLImageElement>(".companion-layer-acc"),
  };
}

// Non-inherited transforms keep the browser from recalculating every SVG
// gradient, stop and path when only a few composited surfaces are moving.
function positionLayers(layers: ReturnType<typeof findLayers>, rig: HeadPose) {
  const { x, y } = rig.head;
  const { head, portrait, shadow, eyes, ears, accessories } = layers;
  if (head)
    head.style.transform = `perspective(calc(var(--pw) * 6)) rotateZ(${2 * x}deg) rotateY(${15 * x}deg) rotateX(${-12 * y}deg)`;
  if (portrait)
    portrait.style.transform = `var(--portrait-frame, perspective(calc(var(--pw) * 5)) rotateY(${12 * x}deg) rotateX(${-10 * y}deg))`;
  if (shadow) shadow.style.translate = `${-50 + 5 * x}% 0`;
  if (eyes) eyes.style.translate = `${rig.eyes.x * 1.38}% ${rig.eyes.y * 1.04}% calc(var(--pw) * 0.17)`;
  if (ears) for (const layer of ears) layer.style.rotate = `${-3 * x}deg`;
  if (accessories) for (const layer of accessories) layer.style.rotate = `${1.8 * x}deg`;
}

export function useCompanionGaze(enabled: boolean, pose: CompanionPoseState, id?: string | null) {
  const root = useRef<HTMLSpanElement>(null);
  const frame = useRef<HeadPose>({ eyes: { ...rest.idle }, head: { ...rest.idle } });
  const layers = useRef<ReturnType<typeof findLayers> | null>(null);
  const hidden = useTabHidden();
  const background = usePageHidden();
  const reduced = usePrefersReducedMotion();
  const [visible, setVisible] = useState(true);
  const active = enabled && !hidden && !background && !reduced && visible;
  // Asset loads and accessory changes can replace individual layers without
  // changing the pose. Refresh the references at commit, never during a turn.
  useLayoutEffect(() => {
    const el = root.current;
    if (!el) {
      layers.current = null;
      return;
    }
    if (!enabled && !layers.current) return;
    const next = findLayers(el);
    if (!active) {
      frame.current.head = { ...rest.idle };
      frame.current.eyes = { ...rest.idle };
    }
    positionLayers(next, frame.current);
    layers.current = enabled ? next : null;
  });
  useEffect(() => {
    if (enabled && root.current) return observeMotionVisibility(root.current, setVisible);
  }, [enabled]);

  useEffect(() => {
    const el = root.current;
    if (!el || !active) return;
    const rig = frame.current;
    const targetKey = id ? `${pose}:${id}` : null;
    let lastTime = 0;
    let dirty = true;
    let pointer: Point | null = null;
    let target = rest[pose];
    let release: ReturnType<typeof setTimeout> | undefined;
    const track = pose !== "sleeping" && pose !== "wave" && pose !== "celebrate" && pose !== "failed";
    function measure() {
      if (dirty && el) {
        dirty = false;
        const rect = el.getBoundingClientRect();
        const near =
          pointer &&
          pointer.x >= rect.left &&
          pointer.x <= rect.right &&
          pointer.y >= rect.top &&
          pointer.y <= rect.bottom;
        let point = pointer;
        if (!near && targetKey && id) {
          if (!targets.has(targetKey)) targets.set(targetKey, findTarget(id, pose));
          point = targets.get(targetKey) ?? pointer;
        }
        target = point ? gazeDirection(rect, point) : rest[pose];
      }
    }
    function tick(time: number) {
      const dt = lastTime ? Math.min(48, time - lastTime) : 1000 / 60;
      if (
        !rig.advanceLids &&
        rig.eyes.x === target.x &&
        rig.eyes.y === target.y &&
        rig.head.x === target.x &&
        rig.head.y === target.y
      ) {
        lastTime = 0;
        return;
      }
      const eyes = approach(rig.eyes, target, 1 - Math.exp(-dt / 32));
      const head = approach(rig.head, target, 1 - Math.exp(-dt / 96));
      if (layers.current) positionLayers(layers.current, rig);
      const movingLids = rig.advanceLids?.(time);
      if (!movingLids) delete rig.advanceLids;
      rig.draw?.(rig);
      lastTime = eyes || head ? time : 0;
      if (eyes || head || movingLids) enqueue(update);
    }
    const update = { measure, tick };
    rig.invalidate = () => enqueue(update);
    const schedule = () => {
      dirty = true;
      enqueue(update);
    };
    const reset = () => {
      pointer = null;
      clearTimeout(release);
      schedule();
    };
    const pointAt = (e: PointerEvent) => {
      if (e.pointerType === "touch" && e.type === "pointermove") return;
      pointer = { x: e.clientX, y: e.clientY };
      clearTimeout(release);
      release = setTimeout(reset, e.pointerType === "touch" ? 900 : 2400);
      schedule();
    };
    const geometry = typeof ResizeObserver === "undefined" || !track ? null : new ResizeObserver(schedule);
    const focus = () => {
      geometry?.disconnect();
      geometry?.observe(el);
      const focused = document.activeElement;
      if (focused && focused !== document.body) geometry?.observe(focused);
      pointer = focused?.matches(":focus-visible") ? visibleCenter(focused) : null;
      schedule();
    };
    const refresh = (companionId: string) => {
      if (companionId === id) schedule();
    };
    const edit = () => {
      if (document.activeElement?.closest(".companion-composer")) reset();
    };

    schedule();
    if (track) {
      focus();
      if (id) {
        workListeners.add(refresh);
        document.addEventListener("selectionchange", edit);
        document.addEventListener("input", edit);
      }
      document.addEventListener("pointermove", pointAt, { passive: true });
      document.addEventListener("pointerdown", pointAt, { passive: true });
      document.addEventListener("pointerleave", reset);
      document.addEventListener("pointercancel", reset);
      document.addEventListener("focusin", focus);
      document.addEventListener("focusout", reset);
      document.addEventListener("scroll", schedule, true);
      window.addEventListener("resize", schedule);
      window.addEventListener("blur", reset);
    }
    return () => {
      geometry?.disconnect();
      workListeners.delete(refresh);
      document.removeEventListener("selectionchange", edit);
      document.removeEventListener("input", edit);
      delete rig.invalidate;
      withdraw(update);
      clearTimeout(release);
      document.removeEventListener("pointermove", pointAt);
      document.removeEventListener("pointerdown", pointAt);
      document.removeEventListener("pointerleave", reset);
      document.removeEventListener("pointercancel", reset);
      document.removeEventListener("focusin", focus);
      document.removeEventListener("focusout", reset);
      document.removeEventListener("scroll", schedule, true);
      window.removeEventListener("resize", schedule);
      window.removeEventListener("blur", reset);
    };
  }, [active, id, pose]);

  return { root, frame, active };
}
