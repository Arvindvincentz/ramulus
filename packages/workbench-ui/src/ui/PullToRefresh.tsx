import { type ReactNode, type RefObject, useCallback, useEffect, useEffectEvent, useRef, useState } from "react";
import { isTouchDragging } from "../shell/touch-drag.ts";
import { watchSingleTouch } from "./single-touch.ts";

type PullRefreshHapticCue = "selection" | "light";
export type PullRefreshPhase = "idle" | "pulling" | "armed" | "refreshing";

export interface PullToRefreshProps {
  onRefresh: () => Promise<void> | void;
  disabled?: boolean;
  className?: string;
  threshold?: number;
  scrollRef?: RefObject<HTMLDivElement | null>;
  onHaptic?: (cue: PullRefreshHapticCue) => void;
  children: ReactNode;
}

const RING_RADIUS = 9;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

function toElement(target: EventTarget | null): Element | null {
  if (target instanceof Element) return target;
  if (target instanceof Node) return target.parentElement;
  return null;
}

function isScrolledFromTop(target: EventTarget | null, container: HTMLElement): boolean {
  const stopAt = container.closest(".rsheet, .app");
  let node = toElement(target);
  while (node) {
    if (node.scrollTop > 0) return true;
    if (node === stopAt) break;
    node = node.parentElement;
  }
  for (let cur: Element | null = container; cur; cur = cur.parentElement) {
    if (cur.scrollTop > 0) return true;
    if (cur === stopAt) break;
  }
  return false;
}

/** Smooth monotonic damped pull curve (`slope = 1` near 0, bounded asymptote at `1.65 * threshold`). */
function dampPullDistance(rawDy: number, threshold: number): number {
  if (rawDy <= 0) return 0;
  const maxPull = Math.max(48, threshold * 1.65);
  return maxPull * (1 - Math.exp(-rawDy / maxPull));
}

interface PullDrag {
  id: number;
  startX: number;
  startY: number;
  engaged: boolean;
  crossed: boolean;
}

export function PullToRefresh({
  onRefresh,
  disabled = false,
  className,
  threshold = 64,
  scrollRef,
  onHaptic,
  children,
}: PullToRefreshProps) {
  const [phase, setPhase] = useState<PullRefreshPhase>("idle");
  const refreshing = phase === "refreshing";
  const indicator = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const arc = useRef<SVGCircleElement>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const assignRef = useCallback(
    (node: HTMLDivElement | null) => {
      rootRef.current = node;
      if (scrollRef) scrollRef.current = node;
    },
    [scrollRef],
  );
  const refresh = useEffectEvent(() => onRefresh());
  const haptic = useEffectEvent(() => onHaptic?.("selection"));

  useEffect(() => {
    const rootNode = rootRef.current;
    if (disabled || !rootNode) return;
    const root: HTMLElement = rootNode;
    let active = true;
    let busy = false;
    let contacts: AbortController | undefined;
    let drag: PullDrag | null = null;
    let drawRaf: number | null = null;
    let pendingDistance = 0;
    const draw = (distance: number) => {
      const progress = Math.min(1, distance / Math.max(1, threshold));
      if (content.current) content.current.style.transform = distance ? `translateY(${Math.round(distance)}px)` : "";
      if (indicator.current) {
        indicator.current.style.opacity = String(busy ? 1 : Math.min(1, progress * 1.35));
        indicator.current.style.transform = `translateY(${Math.round(Math.max(0, distance - 28))}px) scale(${0.75 + progress * 0.25})`;
      }
      arc.current?.setAttribute("stroke-dashoffset", String(RING_CIRCUMFERENCE * (busy ? 0.25 : 1 - progress)));
    };
    const scheduleDraw = (distance: number) => {
      pendingDistance = distance;
      if (typeof requestAnimationFrame !== "function") {
        draw(distance);
        return;
      }
      if (drawRaf === null) {
        drawRaf = requestAnimationFrame(() => {
          drawRaf = null;
          if (active) draw(pendingDistance);
        });
      }
    };
    const reset = () => {
      contacts?.abort();
      if (drawRaf !== null) {
        cancelAnimationFrame(drawRaf);
        drawRaf = null;
      }
      drag = null;
      root.removeEventListener("touchmove", move);
      if (!busy) {
        draw(0);
        setPhase("idle");
      }
    };
    function move(event: TouchEvent) {
      const touch = event.touches[0];
      if (!drag || !touch || event.touches.length !== 1 || drag.id !== touch.identifier || isTouchDragging()) {
        reset();
        return;
      }
      const dy = touch.clientY - drag.startY;
      const dx = Math.abs(touch.clientX - drag.startX);
      if (!drag.engaged) {
        if (
          (dx > 8 && dx >= dy) ||
          dy < -6 ||
          !event.cancelable ||
          toElement(event.target)?.closest('[data-drag-armed="true"]') ||
          isScrolledFromTop(event.target, root)
        ) {
          return reset();
        }
        if (dy < 8 || dy < dx * 1.25) return;
        drag.engaged = true;
        setPhase("pulling");
      }
      if (event.cancelable) event.preventDefault();
      const distance = dampPullDistance(dy, threshold);
      const crossed = distance >= threshold;
      if (crossed !== drag.crossed) {
        drag.crossed = crossed;
        setPhase(crossed ? "armed" : "pulling");
        if (crossed) haptic();
      }
      scheduleDraw(distance);
    }
    const start = (event: TouchEvent) => {
      if (drag || event.touches.length !== 1) return reset();
      const target = toElement(event.target);
      const touch = event.touches[0];
      if (
        !touch ||
        busy ||
        isTouchDragging() ||
        target?.closest(".ptr-root") !== root ||
        target.closest(
          'input, textarea, select, [contenteditable], [data-gesture-lock], [data-drag-armed="true"], .xterm',
        ) ||
        isScrolledFromTop(target, root)
      )
        return;
      drag = { id: touch.identifier, startX: touch.clientX, startY: touch.clientY, engaged: false, crossed: false };
      contacts = watchSingleTouch(reset);
      const { signal } = contacts;
      const scrollHost = root.closest(".rsheet, .app") ?? root;
      scrollHost.addEventListener(
        "scroll",
        () => {
          if (drag && !drag.engaged) reset();
        },
        { capture: true, passive: true, signal },
      );
      if (target && target !== root) {
        // Guard detached virtualized rows whose touchend/touchcancel would not bubble back to `root`.
        target.addEventListener("touchend", (ev) => end(ev as TouchEvent), { signal });
        target.addEventListener("touchcancel", reset, { signal });
      }
      root.addEventListener("touchmove", move, { passive: false });
    };
    const end = (event: TouchEvent) => {
      if (!drag) return;
      const run =
        !event.touches.length &&
        drag.crossed &&
        !isTouchDragging() &&
        Array.from(event.changedTouches).some((t) => t.identifier === drag?.id);
      busy = run;
      reset();
      if (!run) return;
      setPhase("refreshing");
      draw(Math.round(threshold * 0.72));
      const settle = () => {
        if (!active) return;
        busy = false;
        reset();
      };
      try {
        Promise.resolve(refresh()).then(settle, settle);
      } catch {
        settle();
      }
    };
    setPhase("idle");
    draw(0);
    root.addEventListener("touchstart", start, { passive: true });
    root.addEventListener("touchend", end);
    root.addEventListener("touchcancel", reset);
    return () => {
      active = false;
      contacts?.abort();
      root.removeEventListener("touchstart", start);
      root.removeEventListener("touchmove", move);
      root.removeEventListener("touchend", end);
      root.removeEventListener("touchcancel", reset);
    };
  }, [disabled, threshold]);

  if (disabled) {
    return (
      <div ref={assignRef} className={className}>
        {children}
      </div>
    );
  }

  return (
    <div ref={assignRef} className={`ptr-root${className ? ` ${className}` : ""}`} data-ptr-state={phase}>
      <div
        className={`ptr-indicator${refreshing ? " is-refreshing" : ""}`}
        role={refreshing ? "status" : undefined}
        aria-busy={refreshing || undefined}
        aria-hidden={phase === "idle" ? true : undefined}
        ref={indicator}
      >
        <svg className="ptr-ring" viewBox="0 0 24 24" width={22} height={22} aria-hidden="true">
          <circle
            className="ptr-ring-track"
            cx={12}
            cy={12}
            r={RING_RADIUS}
            fill="none"
            stroke="currentColor"
            strokeWidth={2}
            opacity={0.2}
          />
          <circle
            className="ptr-ring-arc"
            cx={12}
            cy={12}
            r={RING_RADIUS}
            fill="none"
            stroke="currentColor"
            strokeWidth={2.2}
            strokeLinecap="round"
            strokeDasharray={RING_CIRCUMFERENCE}
            ref={arc}
            transform="rotate(-90 12 12)"
          />
        </svg>
      </div>
      <div className="ptr-content" ref={content}>
        {children}
      </div>
    </div>
  );
}
