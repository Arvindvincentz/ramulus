import { computeHighlightRanges } from "@ramulus/core";
import { type RefObject, useEffect } from "react";
import { threadScrollScale } from "./use-thread-scroll.ts";

const CSS_HIGHLIGHT_ALL = "ramulus-find";
const CSS_HIGHLIGHT_ACTIVE = "ramulus-find-active";
const MAX_HIGHLIGHT_RANGES = 1500;

interface CssHighlightRegistryLike {
  set(name: string, highlight: unknown): void;
  delete(name: string): boolean;
}
type HighlightCtor = new (...ranges: AbstractRange[]) => unknown;
const highlightsByThread = new Map<HTMLElement, { matches: Range[]; active: Range[] }>();

export function escapeFindAttr(value: string): string {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") return CSS.escape(value);
  return value.replace(/["\\]/g, "\\$&");
}

function getCssHighlightApi(): { registry: CssHighlightRegistryLike; HighlightClass: HighlightCtor } | null {
  const cssObj = (globalThis as { CSS?: { highlights?: CssHighlightRegistryLike } }).CSS;
  const HighlightClass = (globalThis as { Highlight?: HighlightCtor }).Highlight;
  if (!cssObj?.highlights || typeof HighlightClass !== "function") return null;
  return { registry: cssObj.highlights, HighlightClass };
}

export function firstFindRange(entry: HTMLElement, needles: readonly string[]): Range | undefined {
  const walker = entry.ownerDocument.createTreeWalker(entry, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node.nodeValue;
    if (!text?.trim()) continue;
    const match = computeHighlightRanges(text, needles, 1)[0];
    if (!match || match[1] > text.length) continue;
    const range = entry.ownerDocument.createRange();
    range.setStart(node, match[0]);
    range.setEnd(node, match[1]);
    if (range.getBoundingClientRect?.().height > 0) return range;
  }
  return undefined;
}

export function findScrollArea(scroller: HTMLElement) {
  const viewport = scroller.getBoundingClientRect();
  const findBar = scroller.parentElement?.querySelector(".conv-findbar")?.getBoundingClientRect();
  return {
    top: Math.max(viewport.top, findBar?.bottom ?? viewport.top),
    bottom: viewport.bottom,
    height: viewport.height,
  };
}

export function scrollToFindMatch(scroller: HTMLElement | null, entry: HTMLElement, needles: readonly string[]) {
  if (!scroller) return false;
  const match = firstFindRange(entry, needles)?.getBoundingClientRect();
  if (!match) return false;
  const area = findScrollArea(scroller);
  if (area.top >= area.bottom) return false;
  const delta = (match.top + match.bottom - area.top - area.bottom) / 2;
  scroller.scrollTo({
    top: scroller.scrollTop + delta / threadScrollScale(scroller, area.height),
    behavior: "auto",
  });
  return true;
}

function syncCssFindHighlights(): void {
  const api = getCssHighlightApi();
  if (!api) return;
  for (const scroller of [...highlightsByThread.keys()]) {
    if (!scroller.isConnected) highlightsByThread.delete(scroller);
  }
  const threads = [...highlightsByThread.values()];
  const matches = threads.flatMap((thread) => thread.matches);
  const active = threads.flatMap((thread) => thread.active);
  if (matches.length > 0) api.registry.set(CSS_HIGHLIGHT_ALL, new api.HighlightClass(...matches));
  else api.registry.delete(CSS_HIGHLIGHT_ALL);
  if (active.length > 0) api.registry.set(CSS_HIGHLIGHT_ACTIVE, new api.HighlightClass(...active));
  else api.registry.delete(CSS_HIGHLIGHT_ACTIVE);
}

function applyCssFindHighlights(scroller: HTMLElement, needles: readonly string[], activeEntryId: string | null): void {
  const allRanges: Range[] = [];
  const activeRanges: Range[] = [];
  const activeAttr = activeEntryId ? `[data-find-entry="${escapeFindAttr(activeEntryId)}"]` : null;
  const walker = document.createTreeWalker(scroller, NodeFilter.SHOW_TEXT);
  let total = 0;
  while (total < MAX_HIGHLIGHT_RANGES) {
    const node = walker.nextNode();
    if (!node) break;
    const text = node.nodeValue;
    if (!text?.trim()) continue;
    const parent = node.parentElement;
    if (!parent) continue;
    const owner = parent.closest<HTMLElement>("[data-find-entry]");
    if (!owner || !scroller.contains(owner)) continue;
    const ranges = computeHighlightRanges(text, needles, 32);
    if (ranges.length === 0) continue;
    const isActive = Boolean(
      activeEntryId && (owner.dataset.findEntry === activeEntryId || (activeAttr && owner.closest(activeAttr))),
    );
    for (const [start, end] of ranges) {
      if (total >= MAX_HIGHLIGHT_RANGES) break;
      try {
        const range = document.createRange();
        range.setStart(node, start);
        range.setEnd(node, end);
        if (isActive) activeRanges.push(range);
        else allRanges.push(range);
        total += 1;
      } catch {
        // Ignore detached text nodes mid-reconcile.
      }
    }
  }
  highlightsByThread.set(scroller, { matches: allRanges, active: activeRanges });
  syncCssFindHighlights();
}

export function useThreadHighlights(
  scrollRef: RefObject<HTMLElement | null>,
  highlightNeedles: readonly string[],
  activeFindEntryId: string | null,
  hidden: boolean,
) {
  // Refresh text highlights when rows mount or text changes. Scrolling existing rows requires no text scan.
  useEffect(() => {
    const scroller = scrollRef.current;
    if (hidden || highlightNeedles.length === 0 || !scroller || !getCssHighlightApi()) return;

    let rafId: number | null = null;
    const syncHighlights = () => applyCssFindHighlights(scroller, highlightNeedles, activeFindEntryId);
    const scheduleSync = () => {
      if (rafId !== null) return;
      if (typeof requestAnimationFrame === "function") {
        rafId = requestAnimationFrame(() => {
          rafId = null;
          syncHighlights();
        });
      } else {
        syncHighlights();
      }
    };

    scroller.setAttribute("data-thread-find", "");
    syncHighlights();
    const observer = new MutationObserver(scheduleSync);
    observer.observe(scroller, { childList: true, characterData: true, subtree: true });
    return () => {
      observer.disconnect();
      scroller.removeAttribute("data-thread-find");
      if (rafId !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafId);
      }
      if (highlightsByThread.delete(scroller)) syncCssFindHighlights();
    };
  }, [activeFindEntryId, hidden, highlightNeedles, scrollRef]);
}
