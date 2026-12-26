import { type RefObject, useLayoutEffect, useRef } from "react";
import { measureAfterLayout } from "../shell/stage-motion.ts";

type ScrollPosition = { query: string; top: number };

// Filtered results and the full list share a scroller. Record offsets before
// the browser clamps them to a shorter list. Keep only the latest query per tab.
export function useSidebarScroll(
  ref: RefObject<HTMLElement | null>,
  scope: string,
  tab: string,
  query: string,
  visible: boolean,
  scopeReset: "immediate" | "after-layout" = "immediate",
) {
  const positions = useRef(new Map<string, ScrollPosition>());
  const displayed = useRef(new WeakMap<HTMLElement, ScrollPosition>());
  const currentScope = useRef(scope);
  const slot = query ? `${tab}:search` : tab;
  useLayoutEffect(() => {
    const switched = currentScope.current !== scope;
    if (switched) {
      currentScope.current = scope;
      positions.current.clear();
    }
    const el = ref.current;
    if (!el || !visible) return;
    const saved = positions.current.get(slot);
    const position = saved?.query === query ? saved : { query, top: 0 };
    positions.current.set(slot, position);
    // React Activity reconnects effects on a retained Hub after a swipe. The element
    // already holds its offset, even when the last scroll event hasn't fired yet.
    const previous = displayed.current.get(el);
    let cancel: (() => void) | undefined;
    // Only the Inspector lists can defer this check. The mobile Hub can be
    // hidden and reconnected before an observer delivers its first update.
    if (scopeReset === "after-layout" && switched && previous?.top === 0 && typeof ResizeObserver !== "undefined") {
      // A workspace starts at zero. Check after layout in case a scroll
      // event was still queued. A cancelled switch never claims the element.
      cancel = measureAfterLayout(el, () => {
        if (el.scrollTop !== 0) el.scrollTop = 0;
        displayed.current.set(el, position);
      });
    } else if (previous !== position) {
      el.scrollTop = position.top;
      displayed.current.set(el, position);
    }
    const remember = () => {
      if (displayed.current.get(el) === position) position.top = el.scrollTop;
    };
    el.addEventListener("scroll", remember, { passive: true });
    return () => {
      cancel?.();
      el.removeEventListener("scroll", remember);
    };
  }, [ref, slot, query, visible, scope, scopeReset]);

  // Seed the virtualizer on the same render that restores this list. Its
  // layout effect runs before the parent can restore the shared DOM scroller.
  const saved = positions.current.get(slot);
  return currentScope.current === scope && saved?.query === query ? saved.top : 0;
}
