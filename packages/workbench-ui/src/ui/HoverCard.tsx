// Shared Tier-4 interactive hover preview card (`HoverCard`) mounted once in `<OverlayLayer />`.
// Wait for a steady pointer, then allow faster handoff between related previews.
import "./hover-card.css";
import {
  memo,
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useOptionalT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { getActiveCssZoom, useFormTier } from "../shell/context.ts";
import { getInputModality, readSafeAreaInsets } from "../shell/environment.ts";
import { getKeyboardState } from "../shell/keyboard.ts";
import { prefersReducedMotion } from "../workbench/use-smooth-stream.ts";
import { BottomSheet } from "./BottomSheet.tsx";

export type HoverCardSide = "auto" | "right" | "left" | "bottom" | "top";
export type HoverCardSize = "compact" | "default" | "wide";

export interface HoverCardRenderContext {
  close: () => void;
  pinned: boolean;
  togglePin: () => void;
  isSheet: boolean;
}

type PreviewGroup = "reading" | "navigation" | "list" | "attachment";

export interface HoverCardRequest {
  key: string;
  anchor: HTMLElement;
  side?: HoverCardSide | undefined;
  size?: HoverCardSize | undefined;
  cls?: string | undefined;
  ariaLabel?: string | undefined;
  group?: PreviewGroup | undefined;
  canOpen?: (() => boolean) | undefined;
  render: (ctx: HoverCardRenderContext) => ReactNode;
}

interface ActiveHoverCard {
  group: PreviewGroup;
  key: string;
  anchor: HTMLElement;
  side: HoverCardSide;
  size: HoverCardSize;
  cls: string;
  ariaLabel: string;
  pinned: boolean;
  warm: boolean;
  exiting: boolean;
  sheetRequested: boolean;
  render: (ctx: HoverCardRenderContext) => ReactNode;
  revision: number;
}

const READING_OPEN_MS = 550;
const OPEN_MS = 480;
const WARM_OPEN_MS = 180;
const POINTER_SLOP_PX = 6;
const CLOSE_GRACE_MS = 200;
// Safety net for hidden windows or a cancelled --motion-feedback transition.
const EXIT_FALLBACK_MS = 160;
const PLACEMENT_GAP_PX = 10;

type Listener = () => void;

class HoverCardController {
  private state: ActiveHoverCard | null = null;
  private listeners = new Set<Listener>();
  private openTimer: ReturnType<typeof setTimeout> | null = null;
  private closeTimer: ReturnType<typeof setTimeout> | null = null;
  private pending: { request: HoverCardRequest; x: number; y: number } | null = null;
  private scrolled: WeakSet<Node> | null = null;
  private lastTouchAt = 0;
  private pointerInsideCard = false;
  private stationary = false;
  private pointerX = 0;
  private pointerY = 0;
  private revision = 0;

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): ActiveHoverCard | null => this.state;

  isOpen = (): boolean => this.state !== null && !this.state.exiting;

  activeKey = (): string | null => (this.state?.exiting ? null : (this.state?.key ?? null));

  markTouch(): void {
    this.lastTouchAt = Date.now();
    if (this.state && !this.state.pinned && !this.state.sheetRequested) {
      this.close();
    } else {
      this.clearOpenTimer();
    }
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
  }

  private clearOpenTimer(): void {
    if (this.openTimer !== null) {
      clearTimeout(this.openTimer);
      this.openTimer = null;
    }
    this.pending = null;
  }

  private clearCloseTimer(): void {
    if (this.closeTimer !== null) {
      clearTimeout(this.closeTimer);
      this.closeTimer = null;
    }
  }

  private isHoverSuppressed(): boolean {
    if (typeof window === "undefined") return true;
    if (Date.now() - this.lastTouchAt < 800) return true;
    if (getInputModality().lastInput === "touch") return true;
    if (window.matchMedia?.("(hover: none)").matches) return true;
    return false;
  }

  private hasBlockingOverlay(): boolean {
    if (typeof document === "undefined") return false;
    return Boolean(document.querySelector(".veil:not([data-overlay-exit]), .pop:not([data-overlay-exit])"));
  }

  hasPreviewFor(anchor: HTMLElement): boolean {
    return this.pending?.request.anchor === anchor || this.state?.anchor === anchor;
  }

  // Virtualization can remove the trigger while the pointer is inside its preview.
  release(key: string): void {
    if (this.state?.key === key && this.pointerInsideCard) return;
    this.close(key);
  }

  reading(): boolean {
    return this.pointerInsideCard || this.stationary || Boolean(this.state?.pinned);
  }

  // Scrolling can deliver pointerover for a new row without any mouse movement.
  // Wait for actual movement in that scroller before starting another dwell.
  onScroll(target: Node): void {
    this.scrolled ??= new WeakSet();
    this.scrolled.add(target);
    if (this.pending && target.contains(this.pending.request.anchor) && this.openTimer !== null) {
      clearTimeout(this.openTimer);
      this.openTimer = null;
    }
    if (!this.state || this.state.exiting || this.reading() || !target.contains(this.state.anchor)) return;
    // Auto-follow can slide the row away from a motionless pointer.
    if (target instanceof HTMLElement && target.dataset.autoScroll === "true") {
      // Chrome can retarget the pointer before delivering the scroll event.
      // Cancel only the unconfirmed leave. A real move already started exit.
      this.clearCloseTimer();
      this.stationary = true;
      return;
    }
    this.close(this.state.key);
  }

  onPointerMove(event: PointerEvent): void {
    if (event.pointerType === "touch" || event.buttons) return;
    if (this.stationary && event.clientX === this.pointerX && event.clientY === this.pointerY) return;
    this.scrolled = null;
    if (this.pending && !this.pending.request.anchor.contains(event.target as Node)) this.clearOpenTimer();
    const pending = this.pending;
    const current = this.state;
    if (current && !current.exiting) {
      this.pointerX = event.clientX;
      this.pointerY = event.clientY;
      // A layout change can fire pointerleave alone. A move outside both surfaces
      // confirms departure. Keep the old preview during a direct sibling handoff.
      if (this.stationary || this.closeTimer !== null) {
        this.stationary = false;
        if (!current.anchor.contains(event.target as Node)) {
          if (pending && (pending.request.group ?? "reading") === current.group) {
            if (this.closeTimer === null) this.scheduleClose(current.key);
          } else this.beginExit();
        }
      }
    }
    if (!pending) return;
    if (this.openTimer !== null && Math.hypot(event.clientX - pending.x, event.clientY - pending.y) <= POINTER_SLOP_PX)
      return;
    this.startDwell(pending.request, event);
  }

  schedule({ pointer, ...req }: HoverCardRequest & { pointer: ReactPointerEvent<HTMLElement> }): void {
    if (pointer.buttons || this.isHoverSuppressed()) return;
    if (this.state?.pinned && this.state.key !== req.key) return;
    if (this.state?.key === req.key) {
      this.clearCloseTimer();
      this.clearOpenTimer();
      this.state = {
        ...this.state,
        anchor: req.anchor,
        exiting: false,
        side: req.side ?? this.state.side,
        size: req.size ?? this.state.size,
        cls: req.cls ?? this.state.cls,
        ariaLabel: req.ariaLabel ?? this.state.ariaLabel,
        render: req.render,
        revision: ++this.revision,
      };
      this.emit();
      return;
    }
    // Leave the previous card's close timer running until the next card actually opens.
    this.clearOpenTimer();
    if (this.scrolled) {
      for (let node: Node | null = req.anchor; node; node = node.parentNode) {
        if (this.scrolled.has(node)) {
          this.pending = { request: req, x: pointer.clientX, y: pointer.clientY };
          return;
        }
      }
    }
    this.startDwell(req, pointer);
  }

  private startDwell(req: HoverCardRequest, pointer: Pick<PointerEvent, "clientX" | "clientY">): void {
    if (this.openTimer !== null) clearTimeout(this.openTimer);
    this.pending = { request: req, x: pointer.clientX, y: pointer.clientY };
    const group = req.group ?? "reading";
    const delay = this.state?.group === group ? WARM_OPEN_MS : group === "reading" ? READING_OPEN_MS : OPEN_MS;
    this.openTimer = setTimeout(() => {
      this.openTimer = null;
      this.pending = null;
      if (this.isHoverSuppressed() || !req.anchor.isConnected) return;
      if (this.hasBlockingOverlay()) return;
      if (req.canOpen && !req.canOpen()) return;
      if (this.state?.pinned && this.state.key !== req.key) return;
      this.clearCloseTimer();
      const warm = this.state?.group === group && !this.state.exiting;
      this.pointerX = pointer.clientX;
      this.pointerY = pointer.clientY;
      this.state = {
        group,
        key: req.key,
        anchor: req.anchor,
        side: req.side ?? "auto",
        size: req.size ?? "default",
        cls: req.cls ?? "",
        ariaLabel: req.ariaLabel ?? "",
        pinned: false,
        warm,
        exiting: false,
        sheetRequested: false,
        render: req.render,
        revision: ++this.revision,
      };
      this.emit();
    }, delay);
  }

  /** Opens immediately (pinned) — used for explicit touch long-press / peek button or keyboard peek. */
  openSheet(req: HoverCardRequest): void {
    this.clearOpenTimer();
    this.clearCloseTimer();
    this.stationary = false;
    this.pointerInsideCard = false;
    this.state = {
      group: req.group ?? "reading",
      key: req.key,
      anchor: req.anchor,
      side: req.side ?? "auto",
      size: req.size ?? "default",
      cls: req.cls ?? "",
      ariaLabel: req.ariaLabel ?? "",
      pinned: true,
      warm: false,
      exiting: false,
      sheetRequested: true,
      render: req.render,
      revision: ++this.revision,
    };
    this.emit();
  }

  update(key: string, render: HoverCardRequest["render"]): void {
    if (!this.state || this.state.key !== key) return;
    this.state = {
      ...this.state,
      render,
      revision: ++this.revision,
    };
    this.emit();
  }

  scheduleClose(key?: string, delayMs = CLOSE_GRACE_MS): void {
    if (!key || this.pending?.request.key === key) this.clearOpenTimer();
    if (!this.state) return;
    if (key && this.state.key !== key) return;
    if (this.reading() || this.state.exiting) return;
    this.clearCloseTimer();
    this.closeTimer = setTimeout(() => {
      this.closeTimer = null;
      if (!this.state || this.state.pinned || this.pointerInsideCard) return;
      if (key && this.state.key !== key) return;
      this.close(this.state.key);
    }, delayMs);
  }

  leaveDocument(): void {
    this.clearOpenTimer();
    this.beginExit();
  }

  private beginExit(): void {
    const current = this.state;
    if (!current || current.exiting || current.pinned) return;
    if (prefersReducedMotion()) {
      this.close(current.key);
      return;
    }
    this.clearCloseTimer();
    this.stationary = false;
    this.pointerInsideCard = false;
    this.state = { ...current, exiting: true };
    this.closeTimer = setTimeout(() => this.close(current.key), EXIT_FALLBACK_MS);
    this.emit();
  }

  setCardHovered(hovered: boolean): void {
    if (this.state?.exiting) return;
    this.stationary = false;
    this.pointerInsideCard = hovered;
    if (hovered) {
      this.clearOpenTimer();
      this.clearCloseTimer();
    } else if (this.state && !this.state.pinned) {
      this.scheduleClose(this.state.key, 170);
    }
  }

  togglePin(): void {
    if (!this.state) return;
    this.clearOpenTimer();
    this.clearCloseTimer();
    const nextPinned = !this.state.pinned;
    this.state = {
      ...this.state,
      pinned: nextPinned,
      revision: ++this.revision,
    };
    this.emit();
  }

  close(key?: string): void {
    if (!key || this.pending?.request.key === key) this.clearOpenTimer();
    if (!this.state || (key && this.state.key !== key)) return;
    this.clearCloseTimer();
    this.state = null;
    this.stationary = false;
    this.pointerInsideCard = false;
    this.emit();
  }

  resetForTests(): void {
    this.stationary = false;
    this.clearOpenTimer();
    this.clearCloseTimer();
    this.state = null;
    this.pointerInsideCard = false;
    this.scrolled = null;
    this.lastTouchAt = 0;
    this.emit();
  }
}

const HOVER_CARD_SINGLETON_KEY = Symbol.for("ramulus.hoverCard.controller.v1");

function getHoverCardController(): HoverCardController {
  const store = globalThis as Record<symbol, HoverCardController | undefined>;
  const existing = store[HOVER_CARD_SINGLETON_KEY];
  if (existing) return existing;
  const created = new HoverCardController();
  store[HOVER_CARD_SINGLETON_KEY] = created;
  return created;
}

export const hoverCard: HoverCardController = getHoverCardController();

export interface UseHoverCardOptions {
  key: string;
  disabled?: boolean | undefined;
  side?: HoverCardSide | undefined;
  size?: HoverCardSize | undefined;
  cls?: string | undefined;
  ariaLabel?: string | undefined;
  group?: PreviewGroup | undefined;
  render: (ctx: HoverCardRenderContext) => ReactNode;
}

export interface HoverCardTriggerProps {
  onPointerEnter: (e: ReactPointerEvent<HTMLElement>) => void;
  onPointerLeave: (e: ReactPointerEvent<HTMLElement>) => void;
  onPointerDown: (e: ReactPointerEvent<HTMLElement>) => void;
}

/**
 * Binds an element to the singleton Tier-4 HoverCard without subscribing the trigger component to
 * hover-card state changes (zero re-render churn on thread/sidebar lists).
 */
export function useHoverCard(opts: UseHoverCardOptions): {
  triggerProps: HoverCardTriggerProps;
  openPeek: (anchor: HTMLElement) => void;
} {
  const optsRef = useRef(opts);
  optsRef.current = opts;
  const activeKeyRef = useRef(opts.key);
  activeKeyRef.current = opts.key;

  // Close immediately if target disables itself (e.g. ToolRow clicked to expand inline).
  useEffect(() => {
    if (opts.disabled) {
      hoverCard.close(opts.key);
    }
  }, [opts.disabled, opts.key]);

  // Keep live content synced while this trigger's card is actively shown.
  useEffect(() => {
    if (!opts.disabled && hoverCard.activeKey() === opts.key) {
      hoverCard.update(opts.key, opts.render);
    }
  });

  // Clean up on unmount or key change.
  useEffect(() => {
    const key = opts.key;
    return () => {
      hoverCard.release(key);
    };
  }, [opts.key]);

  const onPointerEnter = useCallback((e: ReactPointerEvent<HTMLElement>) => {
    if (e.pointerType === "touch") {
      hoverCard.markTouch();
      return;
    }
    const cur = optsRef.current;
    if (cur.disabled) return;
    hoverCard.schedule({
      pointer: e,
      key: cur.key,
      anchor: e.currentTarget,
      side: cur.side,
      size: cur.size,
      cls: cur.cls,
      ariaLabel: cur.ariaLabel,
      group: cur.group,
      canOpen: () => !optsRef.current.disabled,
      render: (ctx) => optsRef.current.render(ctx),
    });
  }, []);

  const onPointerLeave = useCallback((e: ReactPointerEvent<HTMLElement>) => {
    if (e.pointerType === "touch") return;
    hoverCard.scheduleClose(activeKeyRef.current);
  }, []);

  const onPointerDown = useCallback((e: ReactPointerEvent<HTMLElement>) => {
    if (e.pointerType === "touch") {
      hoverCard.markTouch();
      return;
    }
    // Dismiss unpinned preview on click so clicking the trigger executes cleanly without obstruction.
    const snap = hoverCard.getSnapshot();
    if (!snap || snap.key !== activeKeyRef.current || !snap.pinned) {
      hoverCard.close(activeKeyRef.current);
    }
  }, []);

  const openPeek = useCallback((anchor: HTMLElement) => {
    const cur = optsRef.current;
    if (cur.disabled) return;
    hoverCard.openSheet({
      key: cur.key,
      group: cur.group,
      anchor,
      side: cur.side,
      size: cur.size,
      cls: cur.cls,
      ariaLabel: cur.ariaLabel,
      render: (ctx) => optsRef.current.render(ctx),
    });
  }, []);

  return {
    triggerProps: { onPointerEnter, onPointerLeave, onPointerDown },
    openPeek,
  };
}

function readViewportRect() {
  const z = getActiveCssZoom();
  const safe = readSafeAreaInsets();
  const kb = getKeyboardState();
  const effBottom = Math.max(kb.open ? 0 : safe.bottom, kb.inset);
  const iw = innerWidth / z;
  const ih = innerHeight / z;
  const vv = typeof window !== "undefined" ? window.visualViewport : null;
  const vvTop = vv ? Math.max(0, (vv.offsetTop || 0) / z) : 0;
  const vvH = vv ? vv.height / z : ih;
  const top = vvTop + 10 + safe.top;
  const bottom = Math.min(ih - effBottom, vvTop + vvH - (kb.open ? 0 : safe.bottom)) - 10;
  const left = 10 + safe.left;
  const right = iw - 10 - safe.right;
  return { z, top, bottom, left, right };
}

function placeHoverCard(el: HTMLElement, anchor: HTMLElement, preferred: HoverCardSide): void {
  const { z, top, bottom, left, right } = readViewportRect();
  const raw = anchor.getBoundingClientRect();
  const r =
    z === 1
      ? raw
      : {
          left: raw.left / z,
          top: raw.top / z,
          right: raw.right / z,
          bottom: raw.bottom / z,
          width: raw.width / z,
          height: raw.height / z,
        };

  const w = el.offsetWidth || 440;
  const h = el.offsetHeight || 240;
  const availRight = right - (r.right + PLACEMENT_GAP_PX);
  const availLeft = r.left - PLACEMENT_GAP_PX - left;
  const availBottom = bottom - (r.bottom + PLACEMENT_GAP_PX);
  const availTop = r.top - PLACEMENT_GAP_PX - top;

  let chosen: "right" | "left" | "bottom" | "top";
  if (preferred === "right") {
    chosen =
      availRight >= Math.min(w, 280)
        ? "right"
        : availLeft >= Math.min(w, 280)
          ? "left"
          : availBottom >= availTop
            ? "bottom"
            : "top";
  } else if (preferred === "left") {
    chosen =
      availLeft >= Math.min(w, 280)
        ? "left"
        : availRight >= Math.min(w, 280)
          ? "right"
          : availBottom >= availTop
            ? "bottom"
            : "top";
  } else if (preferred === "top") {
    chosen = availTop >= Math.min(h, 180) || availTop >= availBottom ? "top" : "bottom";
  } else if (preferred === "bottom") {
    chosen = availBottom >= Math.min(h, 180) || availBottom >= availTop ? "bottom" : "top";
  } else {
    // "auto": prefer spare right gutter on wide screens so the reading column stays unobstructed.
    if (availRight >= w + 4) {
      chosen = "right";
    } else if (availBottom >= h || availBottom >= availTop) {
      chosen = "bottom";
    } else {
      chosen = "top";
    }
  }

  let x: number;
  let y: number;
  if (chosen === "right") {
    x = r.right + PLACEMENT_GAP_PX;
    y = r.top - 10;
  } else if (chosen === "left") {
    x = r.left - w - PLACEMENT_GAP_PX;
    y = r.top - 10;
  } else if (chosen === "bottom") {
    x = r.left;
    y = r.bottom + PLACEMENT_GAP_PX;
  } else {
    x = r.left;
    y = r.top - h - PLACEMENT_GAP_PX;
  }

  const clampedX = Math.max(left, Math.min(x, Math.max(left, right - w)));
  const clampedY = Math.max(top, Math.min(y, Math.max(top, bottom - h)));
  el.dataset.side = chosen;
  el.style.left = `${Math.round(clampedX)}px`;
  el.style.top = `${Math.round(clampedY)}px`;
}

/** Mounted once inside `<OverlayLayer />` so HoverCard content shares Shell, Host & i18n contexts. */
export const HoverCardLayer = memo(function HoverCardLayer() {
  const active = useSyncExternalStore(hoverCard.subscribe, hoverCard.getSnapshot, hoverCard.getSnapshot);
  const tier = useFormTier();
  const t = useOptionalT();
  const cardRef = useRef<HTMLDivElement>(null);

  const isMobileSheet = Boolean(active && (tier === "mobile" || (active.sheetRequested && tier === "medium-sheet")));

  // Keep global touch tracker fresh so touch input never spawns stray hover cards.
  useEffect(() => {
    const onTouchStart = () => hoverCard.markTouch();
    document.addEventListener("touchstart", onTouchStart, { passive: true });
    return () => document.removeEventListener("touchstart", onTouchStart);
  }, []);

  // Dismiss on Escape, outside pointerdown, or external container scroll.
  useEffect(() => {
    if (isMobileSheet) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (hoverCard.isOpen()) e.stopPropagation();
        hoverCard.close();
      }
    };
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (target && cardRef.current?.contains(target)) return;
      hoverCard.close();
    };
    const onScroll = (e: Event) => {
      if (e.target instanceof Node && !cardRef.current?.contains(e.target)) hoverCard.onScroll(e.target);
    };
    const onWheel = (e: WheelEvent) => {
      const current = hoverCard.getSnapshot();
      if (!current || current.pinned || !(e.target instanceof Element)) return;
      if (e.target.closest('[data-auto-scroll="true"]')?.contains(current.anchor)) hoverCard.close();
    };
    const onExit = () => hoverCard.leaveDocument();
    const onMove = (e: PointerEvent) => hoverCard.onPointerMove(e);
    document.addEventListener("pointermove", onMove, true);
    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("scroll", onScroll, true);
    document.addEventListener("pointerleave", onExit);
    document.addEventListener("wheel", onWheel, { capture: true, passive: true });
    return () => {
      document.removeEventListener("pointermove", onMove, true);
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("scroll", onScroll, true);
      document.removeEventListener("pointerleave", onExit);
      document.removeEventListener("wheel", onWheel, true);
    };
  }, [isMobileSheet]);

  // A new content revision must not re-anchor a preview to a moving row.
  const anchor = active?.anchor;
  const side = active?.side;
  const key = active?.key;
  useLayoutEffect(() => {
    const el = cardRef.current;
    if (!el || !anchor || !side || isMobileSheet) return;
    const reposition = () => {
      if (hoverCard.getSnapshot()?.exiting) return;
      if (hoverCard.reading()) {
        const { top, bottom, left, right } = readViewportRect();
        const x = Math.max(left, Math.min(el.offsetLeft, right - el.offsetWidth));
        const y = Math.max(top, Math.min(el.offsetTop, bottom - el.offsetHeight));
        el.style.left = `${x}px`;
        el.style.top = `${y}px`;
      } else if (anchor.isConnected) placeHoverCard(el, anchor, side);
      else hoverCard.close(key);
    };
    if (anchor.isConnected) placeHoverCard(el, anchor, side);
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(reposition) : null;
    ro?.observe(el);
    window.addEventListener("resize", reposition, { passive: true });
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", reposition);
    };
  }, [anchor, side, key, isMobileSheet]);

  // Reuse the rendered output when only the wrapper starts fading out.
  const render = active?.render;
  const pinned = Boolean(active?.pinned);
  const content = useMemo(
    () =>
      render?.({
        close: () => hoverCard.close(),
        pinned,
        togglePin: () => hoverCard.togglePin(),
        isSheet: isMobileSheet,
      }),
    [render, pinned, isMobileSheet],
  );
  if (!active) return null;

  if (isMobileSheet) {
    return (
      <BottomSheet
        open
        onClose={() => hoverCard.close()}
        ariaLabel={active.ariaLabel || t?.("hover.previewTitle") || "Preview"}
        cls={`hcard-sheet ${active.cls}`.trim()}
        layer="popover"
        detents={["half", "full"]}
        initialDetent="half"
        closeOnScrim
        closeOnEscape
      >
        {content}
      </BottomSheet>
    );
  }

  return (
    <div
      ref={cardRef}
      className={`hcard ${active.cls}`.trim()}
      role="dialog"
      aria-modal="false"
      aria-label={active.ariaLabel || t?.("hover.previewTitle") || "Preview"}
      data-size={active.size}
      data-pinned={active.pinned ? "true" : undefined}
      data-warm={active.warm ? "true" : undefined}
      inert={active.exiting || undefined}
      onTransitionEnd={(event) => {
        if (active.exiting && event.target === event.currentTarget && event.propertyName === "opacity") {
          hoverCard.close(active.key);
        }
      }}
      onPointerEnter={() => hoverCard.setCardHovered(true)}
      onPointerLeave={() => hoverCard.setCardHovered(false)}
    >
      {content}
    </div>
  );
});

/* ── Cohesive shared anatomy helpers for all HoverCard peeks ── */

export function HoverCardCopyBtn({
  text,
  label,
  onCopy,
}: {
  text: string;
  label: string;
  onCopy: (text: string) => void;
}) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current);
    },
    [],
  );
  return (
    <button
      type="button"
      className="ibtn sm"
      data-tip={label}
      aria-label={label}
      data-copied={copied ? "true" : undefined}
      onClick={(e) => {
        e.stopPropagation();
        onCopy(text);
        setCopied(true);
        if (timerRef.current !== null) clearTimeout(timerRef.current);
        timerRef.current = setTimeout(() => {
          timerRef.current = null;
          setCopied(false);
        }, 1400);
      }}
    >
      <Icon name={copied ? "check" : "copy"} cls="xs" />
    </button>
  );
}

export function HoverCardShell({
  icon,
  iconTone,
  title,
  titleMono,
  subtitle,
  badge,
  actions,
  ctx,
  children,
  footer,
}: {
  icon: ReactNode;
  iconTone?: "ok" | "err" | "run" | undefined;
  title: ReactNode;
  titleMono?: boolean | undefined;
  subtitle?: ReactNode | undefined;
  badge?: ReactNode | undefined;
  actions?: ReactNode | undefined;
  ctx: HoverCardRenderContext;
  children: ReactNode;
  footer?: ReactNode | undefined;
}) {
  const t = useOptionalT();
  const pinLabel = ctx.pinned ? (t?.("hover.unpin") ?? "Unpin") : (t?.("hover.pin") ?? "Pin");
  const closeLabel = t?.("common.close") ?? "Close";
  return (
    <div className="hcard-shell">
      <div className="hcard-head">
        <span className={`hcard-ico${iconTone ? ` is-${iconTone}` : ""}`} aria-hidden="true">
          {icon}
        </span>
        <div className="hcard-title-wrap">
          <div className={`hcard-title${titleMono ? " mono" : ""}`}>{title}</div>
          {subtitle ? <div className="hcard-sub">{subtitle}</div> : null}
        </div>
        {badge}
        <div className="hcard-acts">
          {actions}
          {!ctx.isSheet ? (
            <button
              type="button"
              className="ibtn sm hcard-pin-btn"
              aria-pressed={ctx.pinned}
              aria-label={pinLabel}
              data-tip={pinLabel}
              onClick={(e) => {
                e.stopPropagation();
                ctx.togglePin();
              }}
            >
              <Icon name="pin" cls="xs" />
            </button>
          ) : null}
          {ctx.pinned || ctx.isSheet ? (
            <button
              type="button"
              className="ibtn sm"
              aria-label={closeLabel}
              data-tip={closeLabel}
              onClick={(e) => {
                e.stopPropagation();
                ctx.close();
              }}
            >
              <Icon name="x" cls="xs" />
            </button>
          ) : null}
        </div>
      </div>
      <div className="hcard-body">{children}</div>
      {footer ? <div className="hcard-foot">{footer}</div> : null}
    </div>
  );
}

export function HoverCardSection({
  title,
  meta,
  actions,
  children,
}: {
  title: string;
  meta?: ReactNode | undefined;
  actions?: ReactNode | undefined;
  children: ReactNode;
}) {
  return (
    <section className="hcard-sec">
      <div className="hcard-sec-head">
        <span className="hcard-sec-title">{title}</span>
        {meta ? <span className="hcard-sec-meta">{meta}</span> : null}
        <span className="sp" />
        {actions}
      </div>
      {children}
    </section>
  );
}
