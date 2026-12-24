import type { MobileTabId } from "../state/ui-store.ts";
import { releaseTiming } from "../ui/gesture-motion.ts";
import type { FormTier } from "./context.ts";

export type SwipeKind =
  | "plan-section"
  | "mobile-back"
  | "create-back"
  | "settings-back"
  | "open-left"
  | "close-left"
  | "open-right"
  | "close-right";

interface SwipeContext {
  tier: FormTier;
  mobileSwipeBack?: boolean;
  hub: MobileTabId | null;
  singleWorkspace: boolean;
  settings: boolean;
  immersive: boolean;
  planOverview: boolean;
  canOpenLeft: boolean;
  canOpenRight: boolean;
  leftShown: boolean;
  rightShown: boolean;
  start: "stage" | "reading" | "left" | "right" | "scrim" | "other";
  fromLeft: boolean;
  fromRight: boolean;
  reserved: boolean;
}

/** Resolve once, after axis lock. A covered Stage never supplies the Hub's actions. */
export function resolveSwipe(c: SwipeContext, rightward: boolean): SwipeKind | null {
  const phone = c.tier === "mobile";
  const sheets = c.tier === "medium-sheet";
  if (c.settings) return (phone || sheets) && c.fromLeft && rightward ? "settings-back" : null;
  if (c.immersive) return null;
  if (c.rightShown && (c.start === "right" || c.start === "scrim")) return rightward ? "close-right" : null;
  if (c.leftShown && (c.start === "left" || c.start === "scrim")) return rightward ? null : "close-left";
  if (c.start === "right" || c.start === "left" || c.start === "scrim") return null;
  const reading = c.start === "reading";
  if (phone) {
    if (c.rightShown) return null;
    if (c.hub === "workbench")
      return c.singleWorkspace && c.fromRight && !rightward && c.canOpenRight ? "open-right" : null;
    if (c.hub && c.hub !== "create") return null;
    if (!rightward && c.canOpenRight && (reading || c.fromRight)) return "open-right";
    if (rightward && !c.reserved && (reading || c.fromLeft)) {
      if (c.hub) return "create-back";
      return c.mobileSwipeBack === false ? null : "mobile-back";
    }
    return c.planOverview && c.start === "stage" && !c.fromLeft && !c.fromRight ? "plan-section" : null;
  }
  if (sheets && (c.leftShown || c.rightShown)) return null;
  if (rightward) {
    if ((reading || c.fromLeft) && c.canOpenLeft && !c.leftShown) return "open-left";
    if (reading && c.rightShown) return "close-right";
  } else {
    if ((reading || c.fromRight) && c.canOpenRight && !c.rightShown) return "open-right";
    if (reading && c.leftShown) return "close-left";
  }
  return null;
}

export function swipeStart(target: Element): SwipeContext["start"] | null {
  if (target.closest(".drawer-scrim, .rsheet-scrim")) return "scrim";
  if (
    target.closest(
      "input, textarea, select, button, a, label, summary, [role=button], [role=slider], [role=tab], [contenteditable]:not([contenteditable=false]), .dock, .xterm, .cm-editor, pre, code, table, canvas, video, audio, iframe, .swipe-row, .rsheet, [data-computer-swipe-lock=true], [data-swipe-ignore=true], [data-drag-armed=true], [data-gesture-lock=horizontal], [data-gesture-lock=all], .resizer, .divider",
    )
  )
    return null;
  if (target.closest(".rb")) return "right";
  if (target.closest(".sb")) return "left";
  if (target.closest("[data-shell-swipe=reading]")) return "reading";
  return target.closest(".stage") ? "stage" : "other";
}

/** Defer layout reads until a candidate has clear horizontal intent. */
export function ownsHorizontalScroll(target: Element, root: Element | null, iosBack: boolean): boolean {
  for (let node: Element | null = target; node && node !== root; node = node.parentElement) {
    if (node.scrollWidth <= node.clientWidth + 4) continue;
    const overflow = getComputedStyle(node).overflowX;
    if ((overflow === "auto" || overflow === "scroll") && (!iosBack || Math.abs(node.scrollLeft) > 2)) return true;
  }
  return false;
}

/** Cache geometry once, including the rail, safe area and shadow clearance.
 * The current translation may already be partway through a button-initiated slide. */
export function drawerMotion(app: HTMLElement, panel: HTMLElement, left: boolean) {
  const scrim = app.querySelector<HTMLElement>(".drawer-scrim");
  const style = getComputedStyle(panel);
  const inset = Number.parseFloat(left ? style.left : style.right) || 0;
  const travel = panel.offsetWidth + inset + 8;
  const sign = left ? -1 : 1;
  const origin =
    style.transform && style.transform !== "none" && typeof DOMMatrixReadOnly !== "undefined"
      ? new DOMMatrixReadOnly(style.transform).m41
      : 0;
  panel.dataset.swiping = "true";
  for (const surface of [panel, scrim]) {
    if (!surface) continue;
    surface.style.visibility = "visible";
    surface.style.transition = "none";
  }
  const paint = (dx: number) => {
    const offset = sign * Math.max(0, Math.min(travel, sign * (origin + dx)));
    panel.style.transform = `translate3d(${offset}px, 0, 0)`;
    if (scrim) scrim.style.opacity = String(1 - Math.abs(offset) / travel);
    return offset;
  };
  return {
    paint,
    release(dx: number, velocity: number, show: boolean) {
      const delta = (show ? 0 : sign * travel) - paint(dx);
      // Flush the final finger position before React commits the new seat.
      void style.transform;
      const timing = releaseTiming(style, delta, travel, velocity, !show);
      requestAnimationFrame(() => {
        const open = (left ? app.dataset.sheet : app.dataset.right) === "on";
        if (!panel.isConnected || panel.dataset.swiping || app.dataset.tier !== "medium-sheet" || open !== show) return;
        // Retain CSS ownership so a tap can reverse the transition. Delay
        // visibility by exactly as long as the outgoing panel remains on screen.
        for (const surface of [panel, scrim]) {
          for (const animation of surface?.getAnimations?.() ?? []) {
            if (!("transitionProperty" in animation)) continue;
            if (animation.transitionProperty === "visibility") {
              animation.effect?.updateTiming({ delay: timing.duration });
            } else if (animation.transitionProperty === "transform" || animation.transitionProperty === "opacity") {
              animation.effect?.updateTiming(timing);
            }
          }
        }
      });
    },
  };
}

/** Bind once after the preview mounts. Inherited properties on .app would invalidate
 * the conversation and Hub subtrees on every frame of the drag. */
export function mobileBackMotion(app: HTMLElement) {
  const detail = app.querySelectorAll<HTMLElement>(':scope > :is(.stage, .mob-top[data-mode="detail"], .mob-substrip)');
  const title = app.querySelector<HTMLElement>(':scope > .mob-top[data-mode="hub"]');
  const shadow = app.querySelector<HTMLElement>(":scope > .mob-swipe-shadow");
  const hub = app.querySelector<HTMLElement>(":scope > .mob-hub");
  const list = hub?.querySelector<HTMLElement>(":scope > .mob-hub-scroll");
  return {
    hub,
    paint(distance: number, width: number, zoom: number) {
      const progress = Math.max(0, Math.min(1, distance / width));
      const x = `${(progress * width) / zoom}px`;
      for (const el of detail) el.style.translate = x;
      if (shadow) {
        shadow.style.translate = x;
        shadow.style.opacity = String(Math.min(1, progress / 0.08) * (1 - progress));
      }
      // The list travels less than the leading edge and slows as it comes into focus.
      const depth = (1 - progress) ** 1.28;
      if (title) title.style.translate = `${-24 * depth}% 0`;
      if (hub) hub.style.transform = `translate3d(${-24 * depth}%, 0, 0)`;
      if (list) list.style.transform = `scale(${1 - 0.015 * depth})`;
    },
    clear() {
      for (const el of detail) el.style.removeProperty("translate");
      title?.style.removeProperty("translate");
      shadow?.style.removeProperty("translate");
      shadow?.style.removeProperty("opacity");
      hub?.style.removeProperty("transform");
      list?.style.removeProperty("transform");
    },
  };
}
