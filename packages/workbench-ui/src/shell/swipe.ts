import type { MobileTabId } from "../state/ui-store.ts";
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
    if (c.hub === "companion" && c.canOpenLeft && rightward && c.fromLeft && !c.reserved && !c.leftShown)
      return "open-left";
    if (c.hub && c.hub !== "create") return null;
    if (!rightward && c.canOpenRight && (reading || c.fromRight)) return "open-right";
    if (rightward && !c.reserved && (reading || c.fromLeft)) return c.hub ? "create-back" : "mobile-back";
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
  if (target.closest(".drawer-scrim, .rsheet-scrim, .mob-companion-scrim")) return "scrim";
  if (
    target.closest(
      "input, textarea, select, button, a, label, summary, [role=button], [role=slider], [role=tab], [contenteditable]:not([contenteditable=false]), .dock, .xterm, .cm-editor, pre, code, table, canvas, video, audio, iframe, .swipe-row, .rsheet, [data-computer-swipe-lock=true], [data-swipe-ignore=true], [data-drag-armed=true], [data-gesture-lock=horizontal], [data-gesture-lock=all], .resizer, .divider",
    )
  )
    return null;
  if (target.closest(".rb")) return "right";
  if (target.closest(".sb, .mob-companion-drawer")) return "left";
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
