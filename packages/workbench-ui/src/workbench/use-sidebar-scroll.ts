import { type RefObject, useLayoutEffect, useRef } from "react";

type ScrollPosition = { query: string; top: number };

// Filtered results and the full list share a scroller. Record offsets before
// the browser clamps them to a shorter list. Keep only the latest query per tab.
export function useSidebarScroll(
  ref: RefObject<HTMLElement | null>,
  scope: string,
  tab: string,
  query: string,
  visible: boolean,
) {
  const positions = useRef(new Map<string, ScrollPosition>());
  const displayed = useRef(new WeakMap<HTMLElement, ScrollPosition>());
  const currentScope = useRef(scope);
  const slot = query ? `${tab}:search` : tab;
  useLayoutEffect(() => {
    if (currentScope.current !== scope) {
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
    if (displayed.current.get(el) !== position) {
      el.scrollTop = position.top;
      displayed.current.set(el, position);
    }
    const remember = () => {
      position.top = el.scrollTop;
    };
    el.addEventListener("scroll", remember, { passive: true });
    return () => el.removeEventListener("scroll", remember);
  }, [ref, slot, query, visible, scope]);

  // Seed the virtualizer on the same render that restores this list. Its
  // layout effect runs before the parent can restore the shared DOM scroller.
  const saved = positions.current.get(slot);
  return currentScope.current === scope && saved?.query === query ? saved.top : 0;
}
