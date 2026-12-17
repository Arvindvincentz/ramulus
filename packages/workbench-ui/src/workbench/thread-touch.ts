import { getKeyboardState } from "../shell/keyboard.ts";

/**
 * Returns true if a nested scrollable element inside `scroller` (such as a tool output log,
 * code block, or table) can still scroll in the requested vertical direction and will consume
 * the gesture before it reaches the outer thread scroller.
 */
export function canNestedScrollConsumeY(target: EventTarget | null, scroller: HTMLElement, deltaY: number): boolean {
  if (typeof Element === "undefined" || typeof getComputedStyle !== "function") return false;
  let node: Element | null =
    target instanceof Element
      ? target
      : target && "parentElement" in target
        ? ((target as Node).parentElement ?? null)
        : null;
  while (node && node !== scroller) {
    if (node.scrollHeight > node.clientHeight + 1) {
      const ovY = getComputedStyle(node).overflowY;
      if (ovY === "auto" || ovY === "scroll" || ovY === "overlay") {
        if (deltaY < 0 && node.scrollTop > 0.5) return true;
        if (deltaY > 0 && node.scrollTop + node.clientHeight < node.scrollHeight - 0.5) return true;
      }
    }
    node = node.parentElement;
  }
  return false;
}

/** Observe vertical swipes without intercepting native scrolling or text selection. */
export function observeThreadTouch(
  scroller: HTMLElement,
  options: { dismissKeyboard: () => boolean; onUp?: () => void; onDown?: () => void },
) {
  let start: Touch | undefined;
  let last: Touch | undefined;
  let dismissed = false;
  const begin = (event: TouchEvent) => {
    start = last = event.touches.length === 1 ? event.touches[0] : undefined;
    dismissed = false;
  };
  const move = (event: TouchEvent) => {
    const touch = event.touches[0];
    if (!touch || !last || !start || event.touches.length !== 1) return;
    const dy = touch.clientY - last.clientY;
    const dx = touch.clientX - last.clientX;
    last = touch;
    if (Math.abs(dy) < Math.abs(dx) || canNestedScrollConsumeY(event.target, scroller, -dy)) return;
    if (dy > 2) options.onUp?.();
    else if (dy < -2) options.onDown?.();

    const distance = touch.clientY - start.clientY;
    if (dismissed || distance <= 28 || distance <= Math.abs(touch.clientX - start.clientX) * 1.3) return;
    if (!getKeyboardState().open || !options.dismissKeyboard() || globalThis.getSelection?.()?.toString().trim())
      return;
    const field = document.activeElement;
    if (!(field instanceof HTMLElement) || !scroller.closest(".conv, .companion-talk-stage")?.contains(field)) return;
    dismissed = true;
    field.blur();
  };
  scroller.addEventListener("touchstart", begin, { passive: true });
  scroller.addEventListener("touchmove", move, { passive: true });
  return () => {
    scroller.removeEventListener("touchstart", begin);
    scroller.removeEventListener("touchmove", move);
  };
}
