// Touch and pen gestures shared by tabs, sidebars, and sheets. A sideways pull toward the
// Stage can start dragging from a list immediately. A short hold permits dragging in any
// direction, and a stationary long press opens the row's menu.
import type { HostState } from "@ramulus/client";
import { formatRamulusUri, unscopeIdentifier } from "@ramulus/core";
import {
  type PointerEvent as RPointerEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { consumePressClick, watchPress, watchSingleTouch } from "../ui/single-touch.ts";
import type { InlineTokenSpec } from "../workbench/ComposerEditor.tsx";
import { diffTarget, wsAndRest } from "../workbench/keys.ts";
import { agentMentionToken, fileMentionToken } from "../workbench/model/mentions.ts";
import { keyArg, keyType } from "./api.ts";

type TouchDragOrigin = "tab" | "sidebar" | "right-sheet" | "mobile-tabs" | "hub";

interface TouchDragPayload {
  /** Tab key that Stage can open, move, or split (e.g. `file:ws:src/a.ts`, `diff:ws:unstaged:a.ts`, `agent:a1`). */
  tabKey: string;
  /** Concise label shown in the floating drag pill. */
  title: string;
  /** Source pane ID when dragging an already-open tab; null when dragging from sidebar/inspector/hub. */
  fromPaneId?: string | null;
  /** Optional explicit mention spec inserted when dropped onto an Agent Composer. */
  mention?: InlineTokenSpec | null;
  /** Originating surface so Shell/MobileShell knows which blocking drawer/sheet to auto-tuck. */
  origin?: TouchDragOrigin;
  /** Called once when the gesture transitions into active drag (e.g. close a popover or bottom sheet). */
  onEngage?: () => (() => void) | undefined;
}

export interface TouchDragSession {
  payload: TouchDragPayload;
  pointerId: number;
  pointerType: string;
  x: number;
  y: number;
  startX: number;
  startY: number;
  /** Non-null when hovering an eligible Agent Composer drop zone. */
  overComposerTarget: string | null;
  /** Live contextual hint text shown beneath the floating pill (e.g. "Open in a split below"). */
  dropLabel: string | null;
}

export interface StageDropSink {
  onMove: (x: number, y: number, payload: TouchDragPayload) => { label?: string | null } | null;
  onDrop: (x: number, y: number, payload: TouchDragPayload) => boolean;
  onCancel: () => void;
}

export interface ComposerDropSink {
  target: string;
  getElement: () => HTMLElement | null;
  getDropLabel?: (mention: InlineTokenSpec) => string;
  onDrop: (mention: InlineTokenSpec, payload?: TouchDragPayload) => boolean;
  previewMention?: (active: boolean) => void;
}

/** Converts a Ramulus tab key (`file:*`, `diff:*`, `agent:*`, `term:*`, `browser:*`, `computer:*`) into an atomic Composer mention spec. */
export function parseTabKeyMention(
  tabKey: string,
  hostState?: Pick<
    HostState,
    "agents" | "changesByWorkspace" | "terminals" | "browserSessions" | "computerSessions"
  > | null,
): InlineTokenSpec | null {
  if (!tabKey) return null;
  const kind = keyType(tabKey);
  if (kind === "file") {
    const { rest: path } = wsAndRest(tabKey);
    if (!path) return null;
    const base = path.split("/").pop() || path;
    return {
      kind: "file",
      ref: path,
      label: base,
      token: fileMentionToken(path),
    };
  }
  if (kind === "diff") {
    const parsed = diffTarget(tabKey);
    if (!parsed.path) return null;
    const base = parsed.path.split("/").pop() || parsed.path;
    const changeEntry = hostState?.changesByWorkspace[parsed.ws]?.data?.files.find(
      (f) => f.path === parsed.path && f.area === parsed.area,
    );
    return {
      kind: "file",
      ref: parsed.path,
      label: base,
      token: fileMentionToken(parsed.path),
      ...(changeEntry?.status ? { gitStatus: changeEntry.status } : {}),
    };
  }
  if (kind === "agent") {
    const id = keyArg(tabKey);
    if (!id) return null;
    const agent = hostState?.agents?.find((a) => a.id === id);
    const rawId = unscopeIdentifier(id);
    return {
      kind: "agent",
      ref: rawId,
      label: agent?.title || rawId,
      token: agentMentionToken(id),
    };
  }
  if (kind === "term") {
    const id = keyArg(tabKey);
    if (!id) return null;
    const term = hostState?.terminals?.find((t) => t.id === id);
    const uri = formatRamulusUri({ kind: "terminal", terminalId: unscopeIdentifier(id) });
    return {
      kind: "terminal",
      ref: uri,
      label: term?.customTitle || term?.name || term?.oscTitle || term?.title || unscopeIdentifier(id),
      token: uri,
    };
  }
  if (kind === "browser") {
    const id = keyArg(tabKey);
    if (!id || id.includes(":")) return null;
    const sess = hostState?.browserSessions?.find((b) => b.id === id);
    const uri = formatRamulusUri({ kind: "browser", sessionId: unscopeIdentifier(id) });
    return {
      kind: "browser",
      ref: uri,
      label: sess?.customTitle || sess?.name || sess?.title || sess?.url || unscopeIdentifier(id),
      token: uri,
    };
  }
  if (kind === "computer") {
    const id = keyArg(tabKey);
    if (!id) return null;
    const sess = hostState?.computerSessions?.find((c) => c.id === id);
    const uri = formatRamulusUri({ kind: "computer", sessionId: unscopeIdentifier(id) });
    return {
      kind: "computer",
      ref: uri,
      label: sess?.customTitle || sess?.name || sess?.target.label || unscopeIdentifier(id),
      token: uri,
    };
  }
  return null;
}

let activeSession: TouchDragSession | null = null;
const sessionListeners = new Set<() => void>();
const stageSinks = new Set<StageDropSink>();
const composerSinks = new Set<ComposerDropSink>();
let activeGlobalCleanup: (() => void) | null = null;
let restoreOrigin: (() => void) | undefined;

export function restoreOnAbortedDrop(payload: TouchDragPayload, restore: () => void): void {
  if (activeSession?.payload === payload) restoreOrigin = restore;
}

function emitSession(): void {
  for (const listener of sessionListeners) listener();
}

export function getTouchDragSession(): TouchDragSession | null {
  return activeSession;
}

export function isTouchDragging(): boolean {
  return activeSession !== null;
}

function subscribeSession(listener: () => void): () => void {
  sessionListeners.add(listener);
  return () => sessionListeners.delete(listener);
}

export function useTouchDragSession<T>(select: (session: TouchDragSession | null) => T): T {
  return useSyncExternalStore(
    subscribeSession,
    () => select(activeSession),
    () => select(null),
  );
}

export function registerStageDropSink(sink: StageDropSink): () => void {
  stageSinks.add(sink);
  return () => {
    stageSinks.delete(sink);
  };
}

export function registerComposerDropSink(sink: ComposerDropSink): () => void {
  composerSinks.add(sink);
  return () => {
    composerSinks.delete(sink);
  };
}

function tabComposer(element: Element | null) {
  if (!element) return;
  for (const sink of composerSinks) {
    const box = sink.getElement();
    if (box?.contains(element) && isVisibleDropElement(box)) return sink;
  }
}

export function previewTabMention(element: Element | null) {
  const target = tabComposer(element);
  for (const sink of composerSinks) sink.previewMention?.(sink === target);
}

export function dropTabMention(element: Element | null, key: string, host: HostState) {
  const sink = tabComposer(element);
  const mention = sink && parseTabKeyMention(key, host);
  return !!(sink && mention && sink.onDrop(mention));
}

function isVisibleDropElement(el: HTMLElement | null): el is HTMLElement {
  if (!el || !el.isConnected) return false;
  if (el.classList.contains("disabled")) return false;
  if (el.closest('[data-tab-panel][aria-hidden="true"], .pane[aria-hidden="true"], [data-stage-active="false"]')) {
    return false;
  }
  const rect = el.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

function hitComposerSink(x: number, y: number): ComposerDropSink | null {
  let best: ComposerDropSink | null = null;
  let bestArea = Number.POSITIVE_INFINITY;
  for (const sink of composerSinks) {
    const el = sink.getElement();
    if (!isVisibleDropElement(el)) continue;
    const r = el.getBoundingClientRect();
    // Gentle 10px vertical cushion makes thumb drops onto compact mobile composers effortless.
    if (x >= r.left - 4 && x <= r.right + 4 && y >= r.top - 10 && y <= r.bottom + 10) {
      const area = r.width * r.height;
      if (area < bestArea) {
        bestArea = area;
        best = sink;
      }
    }
  }
  return best;
}

function activeStageSink(): StageDropSink | null {
  let last: StageDropSink | null = null;
  for (const sink of stageSinks) last = sink;
  return last;
}

function setDocumentDragClasses(on: boolean): void {
  if (typeof document === "undefined") return;
  document.documentElement.classList.toggle("tab-dragging", on);
  document.documentElement.classList.toggle("touch-dragging", on);
  if (on) document.documentElement.dataset.touchDragging = "true";
  else delete document.documentElement.dataset.touchDragging;
}

function resolveMentionForPayload(payload: TouchDragPayload): InlineTokenSpec | null {
  return payload.mention ?? parseTabKeyMention(payload.tabKey);
}

function evaluatePointerTarget(
  x: number,
  y: number,
  payload: TouchDragPayload,
): { overComposerTarget: string | null; dropLabel: string | null } {
  const mention = resolveMentionForPayload(payload);
  const composer = mention ? hitComposerSink(x, y) : null;
  const stage = activeStageSink();
  if (composer && mention) {
    stage?.onCancel();
    return {
      overComposerTarget: composer.target,
      dropLabel: composer.getDropLabel?.(mention) ?? mention.token,
    };
  }
  if (stage) {
    const res = stage.onMove(x, y, payload);
    return {
      overComposerTarget: null,
      dropLabel: res?.label ?? null,
    };
  }
  return { overComposerTarget: null, dropLabel: null };
}

function finishActiveSession(commit: boolean, finalX?: number, finalY?: number): void {
  const session = activeSession;
  if (!session) return;
  const cleanup = activeGlobalCleanup;
  activeGlobalCleanup = null;
  cleanup?.();

  const x = finalX ?? session.x;
  const y = finalY ?? session.y;
  const payload = session.payload;

  activeSession = null;
  setDocumentDragClasses(false);
  const restore = restoreOrigin;
  restoreOrigin = undefined;
  emitSession();

  const stage = activeStageSink();
  if (!commit) {
    stage?.onCancel();
    restore?.();
    return;
  }

  const mention = resolveMentionForPayload(payload);
  const composer = mention ? hitComposerSink(x, y) : null;
  if (composer && mention) {
    stage?.onCancel();
    if (!composer.onDrop(mention, payload)) restore?.();
    return;
  }
  if (!stage?.onDrop(x, y, payload)) restore?.();
}

export function cancelTouchDrag(): void {
  finishActiveSession(false);
}

function beginTouchDrag(init: {
  source: EventTarget | null;
  payload: TouchDragPayload;
  pointerId: number;
  pointerType: string;
  x: number;
  y: number;
  startX?: number;
  startY?: number;
}): void {
  if (activeSession) finishActiveSession(false);

  restoreOrigin = init.payload.onEngage?.();
  setDocumentDragClasses(true);

  const initial = evaluatePointerTarget(init.x, init.y, init.payload);
  activeSession = {
    payload: init.payload,
    pointerId: init.pointerId,
    pointerType: init.pointerType,
    x: init.x,
    y: init.y,
    startX: init.startX ?? init.x,
    startY: init.startY ?? init.y,
    overComposerTarget: initial.overComposerTarget,
    dropLabel: initial.dropLabel,
  };
  emitSession();

  if (typeof window === "undefined") return;

  let rafId: number | null = null;
  let pendingPos: { x: number; y: number } | null = null;

  const flushMove = () => {
    rafId = null;
    const cur = activeSession;
    const pos = pendingPos;
    pendingPos = null;
    if (!cur || !pos) return;
    const hit = evaluatePointerTarget(pos.x, pos.y, cur.payload);
    activeSession = {
      ...cur,
      x: pos.x,
      y: pos.y,
      overComposerTarget: hit.overComposerTarget,
      dropLabel: hit.dropLabel,
    };
    emitSession();
  };

  const onPointerMove = (e: PointerEvent) => {
    const cur = activeSession;
    if (!cur || e.pointerId !== cur.pointerId) return;
    pendingPos = { x: e.clientX, y: e.clientY };
    if (typeof requestAnimationFrame !== "function") {
      flushMove();
    } else if (rafId === null) {
      rafId = requestAnimationFrame(flushMove);
    }
  };

  const onPointerUp = (e: PointerEvent) => {
    const cur = activeSession;
    if (!cur || e.pointerId !== cur.pointerId) return;
    finishActiveSession(true, e.clientX, e.clientY);
  };

  const onPointerCancel = (e: PointerEvent) => {
    const cur = activeSession;
    if (!cur || e.pointerId !== cur.pointerId) return;
    finishActiveSession(false);
  };

  const onTouchMove = (e: TouchEvent) => {
    if (activeSession && e.cancelable && e.touches.length === 1) e.preventDefault();
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Escape" && activeSession) {
      e.preventDefault();
      e.stopPropagation();
      finishActiveSession(false);
    }
  };

  const contacts = watchSingleTouch(cancelTouchDrag);
  // A tucked popover unmounts the original row. Touch events still target
  // that detached element and can no longer bubble to the window.
  if (init.pointerType === "touch" && init.source instanceof Element) {
    const { signal } = contacts;
    init.source.addEventListener("touchcancel", cancelTouchDrag, { signal });
    init.source.addEventListener("touchmove", (event) => onTouchMove(event as TouchEvent), { passive: false, signal });
    init.source.addEventListener(
      "touchend",
      (event) => {
        const touch = (event as TouchEvent).changedTouches[0];
        if (touch) finishActiveSession(true, touch.clientX, touch.clientY);
        else cancelTouchDrag();
      },
      { signal },
    );
  }

  window.addEventListener("pointermove", onPointerMove, { capture: true, passive: true });
  window.addEventListener("pointerup", onPointerUp, true);
  window.addEventListener("pointercancel", onPointerCancel, true);
  window.addEventListener("touchmove", onTouchMove, { passive: false });
  window.addEventListener("keydown", onKeyDown, true);
  window.addEventListener("touchcancel", cancelTouchDrag, true);

  activeGlobalCleanup = () => {
    if (rafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    pendingPos = null;
    window.removeEventListener("pointermove", onPointerMove, true);
    window.removeEventListener("pointerup", onPointerUp, true);
    window.removeEventListener("pointercancel", onPointerCancel, true);
    window.removeEventListener("touchmove", onTouchMove);
    window.removeEventListener("keydown", onKeyDown, true);
    contacts.abort();
    window.removeEventListener("touchcancel", cancelTouchDrag, true);
  };
}

interface TouchDragLongPressEvent {
  x: number;
  y: number;
  target: EventTarget | null;
}

export interface UseTouchDragLongPressOptions {
  enabled?: boolean;
  onLongPress?: (event: TouchDragLongPressEvent) => void;
  getDragPayload?: () => TouchDragPayload | null;
  /** Allow an immediate horizontal pull in this direction. Use on lists that scroll vertically. */
  dragToward?: "left" | "right";
  /** Delay before arming a drag in any direction (140ms for directional sources, 240ms otherwise). */
  dragArmMs?: number;
  /** Delay before firing the context-menu `onLongPress` when finger stays still (default 460ms when drag enabled, 420ms otherwise). */
  longPressMs?: number;
  /** Cancel threshold before arming so list scroll & horizontal swipes stay effortless (default 10px). */
  moveThresholdPx?: number;
  /** Drag engagement threshold once armed (default 8px). */
  dragThresholdPx?: number;
  /** Keep the normal tap when released without a drag or a context menu. Defaults to true for directional sources. */
  tapAfterArm?: boolean;
  haptic?: (cue: "light" | "medium") => void;
}

export interface UseTouchDragLongPressResult {
  pressing: boolean;
  dragArmed: boolean;
  onPointerDown: (e: RPointerEvent<HTMLElement>) => void;
  onPointerMove: (e: RPointerEvent<HTMLElement>) => void;
  onPointerUp: (e: RPointerEvent<HTMLElement>) => void;
  onPointerCancel: (e: RPointerEvent<HTMLElement>) => void;
}

const ANTICIPATION_MS = 120;
const HORIZONTAL_DRAG_RATIO = 1.35;

interface PendingTouchPress {
  pointerId: number;
  pointerType: string;
  x: number;
  y: number;
  target: EventTarget | null;
  armed: boolean;
}

export function useTouchDragLongPress({
  enabled = true,
  onLongPress,
  getDragPayload,
  dragToward,
  dragArmMs = dragToward ? 140 : 240,
  longPressMs,
  moveThresholdPx = 10,
  dragThresholdPx = 8,
  tapAfterArm = Boolean(dragToward),
  haptic,
}: UseTouchDragLongPressOptions): UseTouchDragLongPressResult {
  const [pressing, setPressing] = useState(false);
  const [dragArmed, setDragArmed] = useState(false);

  const onLongPressRef = useRef(onLongPress);
  onLongPressRef.current = onLongPress;
  const getDragPayloadRef = useRef(getDragPayload);
  getDragPayloadRef.current = getDragPayload;
  const hapticRef = useRef(haptic);
  hapticRef.current = haptic;

  const pressRef = useRef<PendingTouchPress | null>(null);
  const pressingRef = useRef(false);
  const armedRef = useRef(false);
  const anticipationTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const armTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const menuTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scrollCleanupRef = useRef<(() => void) | null>(null);
  const touchLockCleanupRef = useRef<(() => void) | null>(null);

  const updatePressing = useCallback((next: boolean) => {
    if (pressingRef.current === next) return;
    pressingRef.current = next;
    setPressing(next);
  }, []);

  const updateArmed = useCallback((next: boolean) => {
    if (armedRef.current === next) return;
    armedRef.current = next;
    setDragArmed(next);
  }, []);

  const clearTimersAndListeners = useCallback(() => {
    if (anticipationTimerRef.current !== null) {
      clearTimeout(anticipationTimerRef.current);
      anticipationTimerRef.current = null;
    }
    if (armTimerRef.current !== null) {
      clearTimeout(armTimerRef.current);
      armTimerRef.current = null;
    }
    if (menuTimerRef.current !== null) {
      clearTimeout(menuTimerRef.current);
      menuTimerRef.current = null;
    }
    if (scrollCleanupRef.current) {
      scrollCleanupRef.current();
      scrollCleanupRef.current = null;
    }
    if (touchLockCleanupRef.current) {
      touchLockCleanupRef.current();
      touchLockCleanupRef.current = null;
    }
  }, []);

  const cancel = useCallback(() => {
    clearTimersAndListeners();
    pressRef.current = null;
    updatePressing(false);
    updateArmed(false);
  }, [clearTimersAndListeners, updateArmed, updatePressing]);

  useEffect(() => {
    if (!enabled) {
      cancel();
    }
  }, [enabled, cancel]);

  useEffect(() => {
    return () => {
      clearTimersAndListeners();
      pressRef.current = null;
    };
  }, [clearTimersAndListeners]);

  const onPointerDown = useCallback(
    (e: RPointerEvent<HTMLElement>) => {
      if (!enabled) return;
      if (e.pointerType !== "touch" && e.pointerType !== "pen") return;
      if (isTouchDragging()) return;

      if (pressRef.current) {
        cancel();
        return;
      }

      clearTimersAndListeners();
      const target = e.target;
      const startX = e.clientX;
      const startY = e.clientY;
      pressRef.current = {
        pointerId: e.pointerId,
        pointerType: e.pointerType,
        x: startX,
        y: startY,
        target,
        armed: false,
      };

      const canDrag = Boolean(getDragPayloadRef.current);
      const effectiveMenuMs = longPressMs ?? (canDrag ? 460 : 420);

      scrollCleanupRef.current = watchPress(e.pointerId, cancel, () => {
        if (!pressRef.current?.armed) cancel();
      });

      const anticipationDelay = Math.min(ANTICIPATION_MS, Math.max(0, Math.floor(dragArmMs * 0.5)));
      anticipationTimerRef.current = setTimeout(() => {
        anticipationTimerRef.current = null;
        if (pressRef.current?.pointerId === e.pointerId) {
          updatePressing(true);
        }
      }, anticipationDelay);

      if (canDrag) {
        armTimerRef.current = setTimeout(() => {
          armTimerRef.current = null;
          const current = pressRef.current;
          if (!current || current.pointerId !== e.pointerId) return;
          if (!getDragPayloadRef.current?.()) return;
          current.armed = true;
          if (typeof window !== "undefined" && current.pointerType === "touch" && !touchLockCleanupRef.current) {
            const preventScroll = (event: TouchEvent) => {
              if (pressRef.current?.armed && event.touches.length === 1 && event.cancelable) event.preventDefault();
            };
            window.addEventListener("touchmove", preventScroll, { capture: true, passive: false });
            touchLockCleanupRef.current = () => window.removeEventListener("touchmove", preventScroll, true);
          }
          updateArmed(true);
          hapticRef.current?.("light");
        }, dragArmMs);
      }

      if (onLongPressRef.current) {
        menuTimerRef.current = setTimeout(() => {
          menuTimerRef.current = null;
          const current = pressRef.current;
          if (!current || current.pointerId !== e.pointerId) return;
          clearTimersAndListeners();
          pressRef.current = null;
          updatePressing(false);
          updateArmed(false);
          consumePressClick(current.pointerId);
          hapticRef.current?.("medium");
          onLongPressRef.current?.({ x: current.x, y: current.y, target: current.target });
        }, effectiveMenuMs);
      }
    },
    [enabled, dragArmMs, longPressMs, cancel, clearTimersAndListeners, updateArmed, updatePressing],
  );

  const onPointerMove = useCallback(
    (e: RPointerEvent<HTMLElement>) => {
      const current = pressRef.current;
      if (!current || current.pointerId !== e.pointerId) return;
      const dx = e.clientX - current.x;
      const dy = e.clientY - current.y;
      const distance = Math.hypot(dx, dy);
      const toward = dragToward === "left" ? -dx : dx;
      // An action tray owns its direction even after a slow start.
      if (
        Math.abs(dx) > Math.max(6, Math.abs(dy) * HORIZONTAL_DRAG_RATIO) &&
        (e.currentTarget.closest(".swipe-row[data-swipe-open]") ||
          (dx < 0 && e.currentTarget.closest(".swipe-row[data-swipe-actions-right]")))
      ) {
        cancel();
        return;
      }
      const pullingIn = Boolean(dragToward && toward > Math.abs(dy) * HORIZONTAL_DRAG_RATIO);
      const shouldDrag = current.armed ? distance >= dragThresholdPx : pullingIn && toward >= moveThresholdPx;
      if (!shouldDrag) {
        if (!current.armed && !pullingIn && distance > moveThresholdPx) cancel();
        return;
      }

      const payload = getDragPayloadRef.current?.();
      cancel();
      if (!payload) return;
      if (!current.armed) hapticRef.current?.("light");
      consumePressClick(current.pointerId);
      beginTouchDrag({
        source: current.target,
        payload,
        pointerId: e.pointerId,
        pointerType: current.pointerType,
        x: e.clientX,
        y: e.clientY,
        startX: current.x,
        startY: current.y,
      });
    },
    [dragToward, dragThresholdPx, moveThresholdPx, cancel],
  );

  const onPointerUp = useCallback(
    (e: RPointerEvent<HTMLElement>) => {
      const current = pressRef.current;
      if (current?.pointerId === e.pointerId) {
        if (current.armed && !tapAfterArm) {
          consumePressClick(current.pointerId, true);
        }
        cancel();
      }
    },
    [cancel, tapAfterArm],
  );

  return {
    pressing,
    dragArmed,
    onPointerDown,
    onPointerMove,
    onPointerUp,
    onPointerCancel: cancel,
  };
}
