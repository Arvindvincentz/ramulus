import { type RefObject, useLayoutEffect, useRef, useState } from "react";
import { usePrefersReducedMotion } from "../model/use-resolved-theme.ts";
import type { MobileTabId } from "../state/ui-store.ts";
import { motionTime } from "../ui/gesture-motion.ts";
import { canAnimateStage, cancelStageMotion } from "./stage-motion.ts";

type Slide = "push" | "pop";

/** Keep the actual list and conversation painted only while they share the screen.
 * Route, focus and inert state still commit immediately. A swipe owns its own preview. */
export function useMobileStack(
  root: RefObject<HTMLElement | null>,
  tab: MobileTabId | null,
  detail: boolean,
  blocked: boolean,
) {
  const reduced = usePrefersReducedMotion();
  const [page, setPage] = useState({ tab, detail, slide: null as Slide | null });
  const edge = useRef<number | null>(null);
  const enabled = !blocked && !reduced;
  if (tab !== page.tab || detail !== page.detail || (!enabled && page.slide)) {
    const paired = enabled && tab && page.tab === tab && page.detail !== detail && canAnimateStage();
    setPage({ tab, detail, slide: paired ? (detail ? "push" : "pop") : null });
  }

  useLayoutEffect(() => {
    const app = root.current;
    const pushing = page.slide === "push";
    const start = edge.current ?? (pushing ? 1 : 0);
    edge.current = null;
    if (!page.slide || !app) return;
    const finish = () => setPage((current) => (current === page ? { ...page, slide: null } : current));
    const stage = app.querySelector<HTMLElement>(":scope > .stage");
    const hub = app.querySelector<HTMLElement>(":scope > .mob-hub");
    if (
      !stage ||
      !hub ||
      !canAnimateStage() ||
      stage.querySelector('[data-stage-active="true"] [data-tab-panel]:not([inert]) :is(iframe, webview)')
    ) {
      finish();
      return;
    }
    cancelStageMotion(stage);
    cancelStageMotion(hub);
    const style = getComputedStyle(app);
    const end = pushing ? 0 : 1;
    const duration = motionTime(style, "--motion-sheet", 300) * Math.sqrt(Math.abs(end - start));
    const easing = style.getPropertyValue("--ease-sheet").trim() || "ease-out";
    const timing = { duration, easing, fill: "both" as const };
    const front = (p: number) => ({ translate: `${p * 100}% 0` });
    const back = (p: number) => ({ transform: `translate3d(${(p - 1) * 20}%, 0, 0)`, opacity: 0.82 + 0.18 * p });
    const slide = stage.animate([front(start), front(end)], timing);
    const animations = [slide, hub.animate([back(start), back(end)], timing)];
    for (const bar of app.querySelectorAll<HTMLElement>(":scope > .mob-top")) {
      const frame = bar.dataset.mode === "detail" ? front : back;
      animations.push(bar.animate([frame(start), frame(end)], timing));
    }

    for (const animation of animations) void animation.finished?.catch(() => {});

    // Stay at the final position until React hides the departing page. A fast
    // reverse starts at the current *eased* position, even before the next paint.
    slide.onfinish = finish;
    slide.oncancel = finish;
    window.addEventListener("resize", finish);
    window.addEventListener("blur", finish);
    return () => {
      window.removeEventListener("resize", finish);
      window.removeEventListener("blur", finish);
      const progress = slide.effect?.getComputedTiming().progress;
      if (progress != null) edge.current = start + (end - start) * progress;
      slide.onfinish = null;
      slide.oncancel = null;
      for (const animation of animations) animation.cancel();
    };
  }, [page, root]);
  return page.slide;
}
