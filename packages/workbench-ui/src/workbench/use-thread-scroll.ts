// Critically-damped auto-follow scroll engine and live-arrival tracker for the conversation stream.
// Separates explicit user scroll-up intent from programmatic following & async media height growth so
// streaming glides smoothly at 60/120fps without false detaches, fights zero upward trackpad gestures,
// survives keep-alive display:none tab switches, and remembers reading positions per agent.
import type { Turn } from "@ramulus/core";
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ShellContext, useTabHidden } from "../shell/context.ts";
import { getKeyboardState } from "../shell/keyboard.ts";
import { isComposerMorphing, isKeyboardAnimating, subscribeKeyboardAnimating } from "../shell/keyboard-anim-state.ts";
import { isTabSwitchShortcut } from "../state/shortcuts.ts";
import { prefersReducedMotion } from "./use-smooth-stream.ts";

const REATTACH_PX = 24;
const DETACH_PX = 48;
const FIT_EPSILON_PX = 4;
const EDGE_PX = 8;
const STREAM_ANCHOR_MIN_PX = 88;
const STREAM_ANCHOR_MAX_PX = 240;
const USER_SCROLL_INTENT_MS = 450;
const PROGRAMMATIC_SCROLL_WINDOW_MS = 120;
const INITIAL_SETTLE_MS = 340;
const RESIZE_SHOW_CONFIRM_MS = 80;
const FRESH_ARRIVAL_TTL_MS = 900;
const PREPEND_UNVEIL_TTL_MS = 260;
const SCROLL_SETTLING_FALLBACK_MS = 120;
const MAX_SCROLL_MEMORY = 40;
const READING_SETTLE_FRAMES = 5;
const VIRTUAL_PREPEND_SETTLE_FRAMES = 2;
const UPWARD_KEYS = new Set(["PageUp", "ArrowUp", "Home"]);
const DOWNWARD_KEYS = new Set(["PageDown", "ArrowDown", "End"]);
const EMPTY_FRESH_SET = new Set<string>();

interface PreviewSpace {
  height: number;
  limit: number;
  space: number;
}

function setPreviewSpace(preview: PreviewSpace, scroller: HTMLElement, requested: number) {
  const space = Math.max(0, Math.min(requested, scroller.clientHeight - STREAM_ANCHOR_MIN_PX, STREAM_ANCHOR_MAX_PX));
  if (space === preview.space) return;
  preview.space = space;
  if (space) scroller.style.setProperty("--thread-preview-space", `${space}px`);
  else scroller.style.removeProperty("--thread-preview-space");
}

// A closing log or parallel steps finishing out of order can briefly shorten the
// thread. Hold at most the visible preview's height, outside the measured column.
function updatePreviewSpace(
  preview: PreviewSpace,
  column: HTMLElement,
  scroller: HTMLElement,
  height: number,
  following: boolean,
  reset: boolean,
) {
  if (reset || (!following && !preview.space) || preview.height - height > preview.limit + 1) {
    preview.height = 0;
  } else if (height >= preview.height) {
    const auto = following && column.querySelector<HTMLElement>(".proc-spotlight, .tool-tail, .think-peek");
    // A manual close can briefly render the full output and its preview together.
    const closing = auto
      ? column.querySelector<HTMLElement>(':is(.tool-out-collapse, .act-collapse)[data-open="false"]')
      : null;
    if (auto && !closing?.offsetHeight && !auto.querySelector('[aria-expanded="true"]')) {
      preview.height = height;
      // Include the preview's own margins, but never retain an entire expanded panel.
      preview.limit = auto.parentElement?.offsetHeight ?? auto.offsetHeight;
    } else {
      preview.height = 0;
    }
  }
  setPreviewSpace(preview, scroller, Math.min(scroller.clientHeight / 2, preview.height - height));
}

/**
 * Incremental streaming growth (line wraps, bursts, opening a code block) anchors synchronously
 * before paint so the scrollbar thumb stays locked to the bottom without sawtooth up-down jumping,
 * while sudden tall inserts (cards/media > ~25% viewport) still glide smoothly across frames.
 */
function computeStreamAnchorPx(clientHeight: number): number {
  if (clientHeight <= 0) return STREAM_ANCHOR_MIN_PX;
  return Math.min(STREAM_ANCHOR_MAX_PX, Math.max(STREAM_ANCHOR_MIN_PX, Math.round(clientHeight * 0.25)));
}

/**
 * Positive-hysteresis thresholds for the floating jump-to-latest pill.
 * Guarantees REATTACH_PX < hidePx < showPx with a wide deadband so minor
 * trackpad nudges, bottom padding, or layout jitter never flash or bounce the pill.
 */
function computeJumpThresholds(clientHeight: number): { showPx: number; hidePx: number } {
  const showPx = clientHeight > 0 ? Math.min(140, Math.max(72, Math.round(clientHeight * 0.2))) : 120;
  const hidePx = Math.min(40, Math.max(28, Math.round(showPx * 0.35)));
  return { showPx, hidePx };
}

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

interface ScrollBookmark {
  pinned: boolean;
  scrollTop: number;
  anchor?: ThreadReadingAnchor | undefined;
}

interface PrependAnchor {
  prevHeight: number;
  prevTop: number;
  entry: ThreadReadingAnchor | undefined;
  /**
   * - "armed": request is in flight on the wire; ResizeObserver must NOT consume or shift scrollTop.
   * - "committing": older turns have committed; apply anchor synchronously before paint.
   * - "settling": waiting for trailing layout/measurement frames to stabilize.
   */
  phase: "armed" | "committing" | "settling";
  /** True when VirtualizedThreadUnits owns prepend anchoring and iOS `_holdOffset`. */
  virtualized: boolean;
}

export interface ThreadReadingAnchor {
  entryId: string;
  /** The entry's top in scroll pixels, including progress inside a tall message. */
  offset: number;
}

export function threadScrollScale(scroller: HTMLElement, viewportHeight: number): number {
  return scroller.offsetHeight > 0 && viewportHeight > 0 ? viewportHeight / scroller.offsetHeight : 1;
}

function captureReadingAnchor(scroller: HTMLElement): ThreadReadingAnchor | undefined {
  const bounds = scroller.getBoundingClientRect();
  for (const element of scroller.querySelectorAll<HTMLElement>("[data-find-entry]")) {
    const entryId = element.dataset.findEntry;
    if (!entryId) continue;
    const row = element.getBoundingClientRect();
    if (row.height > 0 && row.bottom > bounds.top + 1 && row.top < bounds.bottom) {
      return { entryId, offset: (row.top - bounds.top) / threadScrollScale(scroller, bounds.height) };
    }
  }
  return undefined;
}

const scrollMemory = new Map<string, ScrollBookmark>();

function saveScrollMemory(agentId: string, bookmark: ScrollBookmark): void {
  if (!agentId) return;
  scrollMemory.delete(agentId);
  scrollMemory.set(agentId, bookmark);
  if (scrollMemory.size > MAX_SCROLL_MEMORY) {
    const oldest = scrollMemory.keys().next().value;
    if (oldest !== undefined) scrollMemory.delete(oldest);
  }
}

function readScrollMemory(agentId: string): ScrollBookmark | undefined {
  const saved = scrollMemory.get(agentId);
  if (!saved) return undefined;
  scrollMemory.delete(agentId);
  scrollMemory.set(agentId, saved);
  return saved;
}

/** Clears persisted in-memory scroll bookmarks (useful in tests). */
export function clearScrollMemoryForTests(): void {
  scrollMemory.clear();
}

/** Callback-backed element ref that also behaves as a standard RefObject for downstream readers. */
interface ElementRef<T extends HTMLElement> extends React.RefObject<T | null> {
  (node: T | null): void;
  current: T | null;
}

function useTrackedRef<T extends HTMLElement>(): [ElementRef<T>, T | null] {
  const [el, setEl] = useState<T | null>(null);
  const ref = useMemo(() => {
    const fn = ((node: T | null) => {
      if (fn.current === node) return;
      fn.current = node;
      setEl(node);
    }) as ElementRef<T>;
    fn.current = null;
    return fn;
  }, []);
  return [ref, el];
}

export interface ThreadScrollController {
  stageRef: React.RefObject<HTMLDivElement | null>;
  scrollRef: ElementRef<HTMLDivElement>;
  colRef: ElementRef<HTMLDivElement>;
  /** Whether auto-follow is currently pinned to the live tail (`data-pin="latest" | "reading"`). */
  pinned: boolean;
  /** Whether the floating jump-to-latest pill should be visible (hysteretic, overflow-aware). */
  showJump: boolean;
  readingEntryId: string | null;
  pinToLatest: () => void;
  jumpToLatest: () => void;
  /** Detaches auto-follow cleanly before programmatic find or historical-turn navigation. */
  detachForNavigation: () => void;
  /** Captures scroll height/offset before prepending older history; invoke returned cleanup once committed (pass false to abort without settling). */
  beginPrependAnchor: () => (commit?: boolean) => void;
}

export function useThreadScroll({
  agentId,
  ready,
  isCached = false,
  pendingSend = false,
  windowTurns,
  offsetForAnchor,
}: {
  agentId: string;
  ready: boolean;
  isCached?: boolean | undefined;
  pendingSend?: boolean;
  windowTurns?: readonly Turn[] | undefined;
  offsetForAnchor?: (anchor: ThreadReadingAnchor) => number | undefined;
}): ThreadScrollController {
  const shell = useContext(ShellContext);
  const tabHidden = useTabHidden();
  const stageRef = useRef<HTMLDivElement>(null);
  const [scrollRef, scrollEl] = useTrackedRef<HTMLDivElement>();
  const [colRef, colEl] = useTrackedRef<HTMLDivElement>();
  const shellRef = useRef(shell);
  shellRef.current = shell;
  const tabHiddenRef = useRef(tabHidden);
  tabHiddenRef.current = tabHidden;
  const readyRef = useRef(ready);
  readyRef.current = ready;
  const prevCachedRef = useRef(isCached);
  const offsetForAnchorRef = useRef(offsetForAnchor);
  offsetForAnchorRef.current = offsetForAnchor;

  const initialSaved = useMemo(() => readScrollMemory(agentId), [agentId]);
  const initialPinned = initialSaved ? initialSaved.pinned : true;
  const [pinned, setPinned] = useState(initialPinned);
  const [showJump, setShowJump] = useState(false);
  const [readingEntryId, setReadingEntryId] = useState<string | null>(initialSaved?.anchor?.entryId ?? null);
  const pinnedRef = useRef(initialPinned);
  const showJumpRef = useRef(false);
  const stickyRef = useRef(initialPinned);
  const restorePendingRef = useRef(true);
  const hadPositiveViewportRef = useRef(false);
  const liveBookmarkRef = useRef<ScrollBookmark>(initialSaved ?? { pinned: initialPinned, scrollTop: 0 });
  const chaseRafRef = useRef<number | null>(null);
  const chaseLastTsRef = useRef<number | null>(null);
  const chasePosRef = useRef<number | null>(null);
  const chaseForceGlideRef = useRef(false);
  const pendingKeyboardChaseRef = useRef<{ instant: boolean; forceGlide: boolean } | null>(null);
  const initialSettleUntilRef = useRef(0);
  const pinRafRef = useRef<number | null>(null);
  const prependRafRef = useRef<number | null>(null);
  const jumpShowTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prependAnchorRef = useRef<PrependAnchor | null>(null);
  const touchYRef = useRef<number | null>(null);
  const touchXRef = useRef<number | null>(null);
  const touchStartYRef = useRef<number | null>(null);
  const touchStartXRef = useRef<number | null>(null);
  const touchDismissedKbRef = useRef(false);
  const lastUpwardIntentRef = useRef(0);
  const lastDownwardIntentRef = useRef(0);
  const programmaticWriteAtRef = useRef(0);
  const lastScrollTopRef = useRef(0);
  const lastScrollHeightRef = useRef(0);
  const lastClientHeightRef = useRef(0);
  const lastClientWidthRef = useRef(0);
  const previousWindowRef = useRef(windowTurns);
  const scrollbarDraggingRef = useRef(false);
  const disclosureRef = useRef<{ limit: number; until: number } | "paused" | null>(null);
  const previewRef = useRef<PreviewSpace | null>(null);
  const running = pendingSend || windowTurns?.at(-1)?.status === "running";

  const isCollapsed = useCallback((el: HTMLDivElement | null): boolean => {
    if (!el) return true;
    if (tabHiddenRef.current) return true;
    if (el.clientHeight > 0) {
      hadPositiveViewportRef.current = true;
      return false;
    }
    return hadPositiveViewportRef.current;
  }, []);

  const updatePinned = useCallback((next: boolean) => {
    if (pinnedRef.current === next) return;
    pinnedRef.current = next;
    setPinned(next);
  }, []);

  const updateShowJump = useCallback((next: boolean) => {
    if (showJumpRef.current === next) return;
    showJumpRef.current = next;
    setShowJump(next);
  }, []);

  const cancelJumpShowTimer = useCallback(() => {
    if (jumpShowTimerRef.current !== null) {
      clearTimeout(jumpShowTimerRef.current);
      jumpShowTimerRef.current = null;
    }
  }, []);

  const syncJumpVisibility = useCallback(
    (
      el: HTMLDivElement | null,
      opts?: { deferShow?: boolean; knownSh?: number; knownCh?: number; knownTop?: number },
    ) => {
      if (!readyRef.current || !el || stickyRef.current) {
        cancelJumpShowTimer();
        updateShowJump(false);
        return;
      }
      if (opts?.knownCh === undefined && isCollapsed(el)) {
        cancelJumpShowTimer();
        return;
      }
      const ch = opts?.knownCh ?? el.clientHeight;
      if (ch <= 0) {
        cancelJumpShowTimer();
        return;
      }
      const sh = opts?.knownSh ?? el.scrollHeight;
      const maxTop = Math.max(0, sh - ch);
      const rawTop = opts?.knownTop ?? el.scrollTop;
      const clampedTop = Math.max(0, Math.min(maxTop, rawTop));
      const gap = Math.max(0, maxTop - clampedTop);
      const { showPx, hidePx } = computeJumpThresholds(ch);

      // Never show when content fits in viewport or user is already near the bottom.
      if (ch <= 0 || maxTop <= FIT_EPSILON_PX || gap <= hidePx) {
        cancelJumpShowTimer();
        updateShowJump(false);
        return;
      }

      if (showJumpRef.current) {
        // Already visible and above hidePx: hold steady across the hysteresis deadband.
        cancelJumpShowTimer();
        return;
      }

      if (gap < showPx) {
        cancelJumpShowTimer();
        return;
      }

      if (opts?.deferShow) {
        if (jumpShowTimerRef.current === null) {
          jumpShowTimerRef.current = setTimeout(() => {
            jumpShowTimerRef.current = null;
            const curEl = scrollRef.current;
            if (!curEl || !readyRef.current || isCollapsed(curEl) || stickyRef.current) return;
            const curCh = curEl.clientHeight;
            const curMaxTop = Math.max(0, curEl.scrollHeight - curCh);
            const curTop = Math.max(0, Math.min(curMaxTop, curEl.scrollTop));
            const curGap = Math.max(0, curMaxTop - curTop);
            const { showPx: curShowPx } = computeJumpThresholds(curCh);
            if (curCh > 0 && curMaxTop > FIT_EPSILON_PX && curGap >= curShowPx) {
              updateShowJump(true);
            }
          }, RESIZE_SHOW_CONFIRM_MS);
        }
        return;
      }

      cancelJumpShowTimer();
      updateShowJump(true);
    },
    [cancelJumpShowTimer, isCollapsed, scrollRef, updateShowJump],
  );

  const bookmarkTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancelBookmarkTimer = useCallback(() => {
    if (bookmarkTimerRef.current !== null) {
      clearTimeout(bookmarkTimerRef.current);
      bookmarkTimerRef.current = null;
    }
  }, []);

  const recordBookmark = useCallback(
    (nextPinned: boolean, scrollTop: number, keepAnchor?: ThreadReadingAnchor) => {
      cancelBookmarkTimer();
      const el = scrollRef.current;
      const anchor = !nextPinned && el ? (keepAnchor ?? captureReadingAnchor(el)) : undefined;
      const bm: ScrollBookmark = { pinned: nextPinned, scrollTop, anchor };
      const previousEntryId = liveBookmarkRef.current.anchor?.entryId ?? null;
      liveBookmarkRef.current = bm;
      saveScrollMemory(agentId, bm);
      const nextEntryId = anchor?.entryId ?? null;
      if (previousEntryId !== nextEntryId) setReadingEntryId(nextEntryId);
    },
    [agentId, cancelBookmarkTimer, scrollRef],
  );

  const scheduleScrollBookmark = useCallback(
    (nextPinned: boolean, scrollTop: number) => {
      if (nextPinned) {
        recordBookmark(true, scrollTop);
        return;
      }
      liveBookmarkRef.current = { pinned: false, scrollTop, anchor: undefined };
      saveScrollMemory(agentId, liveBookmarkRef.current);
      if (bookmarkTimerRef.current !== null) clearTimeout(bookmarkTimerRef.current);
      bookmarkTimerRef.current = setTimeout(() => {
        bookmarkTimerRef.current = null;
        const el = scrollRef.current;
        if (!el || tabHiddenRef.current || stickyRef.current) return;
        // Once even the jump button would stay visible without the reserve,
        // discard it while idle. This cannot clamp the reader or interrupt a drag.
        const preview = previewRef.current;
        if (preview?.space && !scrollbarDraggingRef.current) {
          const gap = el.scrollHeight - el.clientHeight - el.scrollTop;
          if (gap > preview.space + computeJumpThresholds(el.clientHeight).showPx) {
            preview.height = 0;
            setPreviewSpace(preview, el, 0);
          }
        }
        recordBookmark(false, el.scrollTop);
      }, 120);
    },
    [agentId, recordBookmark, scrollRef],
  );

  const writeScrollTop = useCallback(
    (el: HTMLDivElement, nextTop: number, knownSh?: number, knownCh?: number): number => {
      const ch = knownCh ?? el.clientHeight;
      const sh = knownSh ?? el.scrollHeight;
      const maxTop = Math.max(0, sh - ch);
      const clamped = Math.max(0, Math.min(maxTop, nextTop));
      if (Math.abs(el.scrollTop - clamped) > 0.5) {
        const now = Date.now();
        programmaticWriteAtRef.current = now;
        el.dataset.threadScrollWriteAt = String(now);
        el.scrollTop = clamped;
      }
      // Record the browser's actual clamped offset so fractional-DPR bottom clamping never makes
      // `onScroll` misclassify an unreachable sub-pixel target as upward user scroll (`movedUp`).
      const actual = Math.max(0, Math.min(maxTop, el.scrollTop));
      lastScrollTopRef.current = actual;
      lastScrollHeightRef.current = sh;
      lastClientHeightRef.current = ch;
      return actual;
    },
    [],
  );

  useLayoutEffect(() => {
    // A keep-alive tab must retain its scroll range until the reading anchor
    // has been restored. A detached reader can still be inside that range.
    if (tabHidden) return;
    if (ready && scrollEl && running) {
      // An optimistic send should use the previous turn's space immediately,
      // without animating it away during the wait for the Host event.
      scrollEl.dataset.holdPreview = "true";
      previewRef.current ??= { height: 0, limit: 0, space: 0 };
      return;
    }
    if (ready && scrollEl && !pinned) return;
    const preview = previewRef.current;
    if (ready && scrollEl && preview?.height && !restorePendingRef.current && !prefersReducedMotion()) {
      // Stop may remove the live strip and a preview simultaneously. Include
      // both in one release instead of snapping to the shorter column first.
      const top = lastScrollTopRef.current;
      const lost = top + scrollEl.clientHeight - scrollEl.scrollHeight;
      if (lost > 1 && lost <= STREAM_ANCHOR_MAX_PX && !scrollbarDraggingRef.current) {
        setPreviewSpace(preview, scrollEl, preview.space + lost);
        writeScrollTop(scrollEl, top);
      }
    }
    previewRef.current = null;
    if (scrollEl) {
      delete scrollEl.dataset.holdPreview;
      scrollEl.style.removeProperty("--thread-preview-space");
    }
  }, [ready, running, pinned, scrollEl, tabHidden, writeScrollTop]);

  const cancelChase = useCallback(() => {
    if (chaseRafRef.current !== null) {
      cancelAnimationFrame(chaseRafRef.current);
      chaseRafRef.current = null;
    }
    chaseLastTsRef.current = null;
    chasePosRef.current = null;
    chaseForceGlideRef.current = false;
    pendingKeyboardChaseRef.current = null;
  }, []);

  const cancelPinRaf = useCallback(() => {
    if (pinRafRef.current !== null) {
      cancelAnimationFrame(pinRafRef.current);
      pinRafRef.current = null;
    }
  }, []);

  const cancelPrependRaf = useCallback(() => {
    if (prependRafRef.current !== null) {
      cancelAnimationFrame(prependRafRef.current);
      prependRafRef.current = null;
    }
  }, []);

  const clearPrependAnchor = useCallback(() => {
    cancelPrependRaf();
    prependAnchorRef.current = null;
    if (scrollRef.current) {
      delete scrollRef.current.dataset.restoringAnchor;
      delete scrollRef.current.dataset.prependSettling;
    }
  }, [cancelPrependRaf, scrollRef]);

  const syncEdges = useCallback(
    (knownSh?: number, knownCh?: number, knownTop?: number) => {
      const stage = stageRef.current;
      if (!stage) return;
      let sh = knownSh;
      let ch = knownCh;
      let top = knownTop;
      if (sh === undefined || ch === undefined || top === undefined) {
        const el = scrollRef.current;
        if (!el || isCollapsed(el)) return;
        ch = el.clientHeight;
        sh = el.scrollHeight;
        top = el.scrollTop;
      }
      const topVal = top > EDGE_PX ? "true" : "false";
      const botVal = sh - top - ch > EDGE_PX ? "true" : "false";
      if (stage.dataset.scrollTop !== topVal) stage.dataset.scrollTop = topVal;
      if (stage.dataset.scrollBottom !== botVal) stage.dataset.scrollBottom = botVal;
    },
    [isCollapsed, scrollRef],
  );

  const applyPrependAnchor = useCallback(
    (el: HTMLDivElement, forceCommit = false): boolean => {
      const anchor = prependAnchorRef.current;
      if (!anchor) return false;
      if (anchor.phase === "armed" && !forceCommit) return false;
      if (anchor.virtualized) {
        if (forceCommit && anchor.phase === "armed") {
          anchor.phase = "settling";
        }
        const ch = el.clientHeight;
        const sh = el.scrollHeight;
        const maxTop = Math.max(0, sh - ch);
        const curTop = Math.max(0, Math.min(maxTop, el.scrollTop));
        anchor.prevHeight = sh;
        anchor.prevTop = curTop;
        lastScrollTopRef.current = curTop;
        lastScrollHeightRef.current = sh;
        lastClientHeightRef.current = ch;
        recordBookmark(false, curTop, anchor.entry);
        syncEdges(sh, ch, curTop);
        return true;
      }
      if (forceCommit && anchor.phase === "armed") {
        anchor.phase = "committing";
      }
      const delta = el.scrollHeight - anchor.prevHeight;
      const anchoredTop = anchor.entry && offsetForAnchorRef.current?.(anchor.entry);
      if (anchoredTop !== undefined || delta > 0) {
        const targetTop = anchoredTop ?? anchor.prevTop + delta;
        const shifted = Math.abs(el.scrollTop - targetTop) > 0.5;
        if (forceCommit || Math.abs(delta) > 0.5 || shifted) {
          anchor.phase = "settling";
        }
        // Only write scrollTop when drift exceeds sub-pixel noise so active trackpad/touch
        // momentum glides uninterrupted across the page boundary.
        const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
        const nextTop = shifted ? writeScrollTop(el, targetTop) : Math.max(0, Math.min(maxTop, el.scrollTop));
        anchor.prevHeight = el.scrollHeight;
        anchor.prevTop = nextTop;
        recordBookmark(false, nextTop, anchor.entry);
        syncEdges();
      }
      return true;
    },
    [recordBookmark, syncEdges, writeScrollTop],
  );

  const settleVirtualizedPrepend = useCallback(
    (anchor: PrependAnchor) => {
      cancelPrependRaf();
      anchor.phase = "settling";
      const el = scrollRef.current;
      if (el) el.dataset.prependSettling = "true";
      let remaining = VIRTUAL_PREPEND_SETTLE_FRAMES;
      const settle = () => {
        prependRafRef.current = null;
        if (prependAnchorRef.current !== anchor) return;
        const current = scrollRef.current;
        if (!current || isCollapsed(current) || stickyRef.current) {
          clearPrependAnchor();
          return;
        }
        const ch = current.clientHeight;
        const sh = current.scrollHeight;
        const top = Math.max(0, Math.min(Math.max(0, sh - ch), current.scrollTop));
        lastScrollTopRef.current = top;
        lastScrollHeightRef.current = sh;
        lastClientHeightRef.current = ch;
        syncEdges(sh, ch, top);
        syncJumpVisibility(current, { knownSh: sh, knownCh: ch, knownTop: top });
        if (--remaining > 0 && typeof requestAnimationFrame === "function") {
          prependRafRef.current = requestAnimationFrame(settle);
        } else {
          clearPrependAnchor();
        }
      };
      if (typeof requestAnimationFrame === "function") prependRafRef.current = requestAnimationFrame(settle);
      else settle();
    },
    [cancelPrependRaf, clearPrependAnchor, isCollapsed, scrollRef, syncEdges, syncJumpVisibility],
  );

  const settleReadingAnchor = useCallback(
    (anchor: PrependAnchor) => {
      cancelPrependRaf();
      anchor.phase = "settling";
      const el = scrollRef.current;
      if (el) {
        el.dataset.prependSettling = "true";
        if (anchor.entry) el.dataset.restoringAnchor = "true";
      }
      let remaining = anchor.entry ? READING_SETTLE_FRAMES : 1;
      const settle = () => {
        prependRafRef.current = null;
        if (prependAnchorRef.current !== anchor) return;
        const current = scrollRef.current;
        if (!current || isCollapsed(current) || stickyRef.current) {
          clearPrependAnchor();
          return;
        }
        applyPrependAnchor(current);
        syncJumpVisibility(current);
        // Non-virtual rows or late-measured media can settle over a few frames after commit.
        if (--remaining > 0 && typeof requestAnimationFrame === "function") {
          prependRafRef.current = requestAnimationFrame(settle);
        } else {
          clearPrependAnchor();
        }
      };
      if (typeof requestAnimationFrame === "function") prependRafRef.current = requestAnimationFrame(settle);
      else settle();
    },
    [applyPrependAnchor, cancelPrependRaf, clearPrependAnchor, isCollapsed, scrollRef, syncJumpVisibility],
  );

  const chaseToBottom = useCallback(
    (instant = false, forceGlide = false, knownSh?: number, knownCh?: number) => {
      const el = scrollRef.current;
      if (!el || prependAnchorRef.current) return;
      if (isKeyboardAnimating()) {
        // Defer scroll writes until GPU keyboard lift/dismiss commits so `.col`'s transform is never disturbed.
        if (chaseRafRef.current !== null) {
          cancelAnimationFrame(chaseRafRef.current);
          chaseRafRef.current = null;
        }
        chaseLastTsRef.current = null;
        chasePosRef.current = null;
        chaseForceGlideRef.current = false;
        const prevPending = pendingKeyboardChaseRef.current;
        pendingKeyboardChaseRef.current = {
          instant: instant || (prevPending?.instant ?? false),
          forceGlide: forceGlide || (prevPending?.forceGlide ?? false),
        };
        return;
      }
      let ch = knownCh;
      if (ch === undefined) {
        if (isCollapsed(el)) return;
        ch = el.clientHeight;
      } else if (tabHiddenRef.current || (hadPositiveViewportRef.current && ch === 0)) {
        return;
      } else if (ch > 0) {
        hadPositiveViewportRef.current = true;
      }
      const sh = knownSh ?? el.scrollHeight;
      const maxTop = Math.max(0, sh - ch);
      const curTop = el.scrollTop;
      const delta = maxTop - curTop;

      if (instant || prefersReducedMotion() || Math.abs(delta) <= 1 || delta < 0) {
        cancelChase();
        const top = writeScrollTop(el, maxTop, sh, ch);
        recordBookmark(stickyRef.current, top);
        syncEdges(sh, ch, top);
        return;
      }

      if (forceGlide) chaseForceGlideRef.current = true;
      if (chaseRafRef.current !== null) return;
      chasePosRef.current = curTop;

      const step = (now: number) => {
        chaseRafRef.current = null;
        if (!stickyRef.current || prependAnchorRef.current) {
          chaseLastTsRef.current = null;
          chasePosRef.current = null;
          chaseForceGlideRef.current = false;
          return;
        }
        if (isKeyboardAnimating()) {
          const prevPending = pendingKeyboardChaseRef.current;
          pendingKeyboardChaseRef.current = {
            instant: prevPending?.instant ?? false,
            forceGlide: chaseForceGlideRef.current || (prevPending?.forceGlide ?? false),
          };
          chaseLastTsRef.current = null;
          chasePosRef.current = null;
          chaseForceGlideRef.current = false;
          return;
        }
        const curEl = scrollRef.current;
        if (!curEl || tabHiddenRef.current) {
          chaseLastTsRef.current = null;
          chasePosRef.current = null;
          chaseForceGlideRef.current = false;
          return;
        }
        const curCh = curEl.clientHeight;
        if (curCh > 0) hadPositiveViewportRef.current = true;
        else if (hadPositiveViewportRef.current) {
          chaseLastTsRef.current = null;
          chasePosRef.current = null;
          chaseForceGlideRef.current = false;
          return;
        }

        const curSh = curEl.scrollHeight;
        const target = Math.max(0, curSh - curCh);
        const liveTop = curEl.scrollTop;
        // Sub-pixel floating accumulator prevents 1px stair-stepping on 1x DPR displays while
        // resyncing immediately if layout or browser clamping moved scrollTop externally.
        let curPos = chasePosRef.current ?? liveTop;
        if (Math.abs(liveTop - curPos) > 2.5) {
          curPos = liveTop;
        }
        const remaining = target - curPos;

        if (remaining <= 1 || remaining < -0.5) {
          const top = writeScrollTop(curEl, target, curSh, curCh);
          recordBookmark(true, top);
          chaseLastTsRef.current = null;
          chasePosRef.current = null;
          chaseForceGlideRef.current = false;
          syncEdges(curSh, curCh, top);
          return;
        }

        const dt = chaseLastTsRef.current === null ? 16 : Math.min(40, Math.max(4, now - chaseLastTsRef.current));
        chaseLastTsRef.current = now;
        // Frame-rate-independent critically-damped chase (velvety during streaming, brisker on explicit jump).
        const rate = chaseForceGlideRef.current ? 0.0185 : 0.0135;
        const alpha = 1 - Math.exp(-dt * rate);
        // Spread tall live inserts across frames. Initial history uses the instant path
        // above, and an explicit jump keeps its brisker catch-up rate.
        const maxStep = (Math.max(curCh, remaining) * dt) / 360;
        const stepPx = chaseForceGlideRef.current ? remaining * alpha : Math.min(remaining * alpha, maxStep);
        const nextPos = Math.min(target, curPos + Math.max(0.35, stepPx));
        chasePosRef.current = nextPos;
        const top = writeScrollTop(curEl, nextPos, curSh, curCh);
        recordBookmark(true, top);
        syncEdges(curSh, curCh, top);

        if (target - nextPos > 1) {
          chaseRafRef.current = requestAnimationFrame(step);
        } else {
          const finalTop = writeScrollTop(curEl, target, curSh, curCh);
          recordBookmark(true, finalTop);
          chaseLastTsRef.current = null;
          chasePosRef.current = null;
          chaseForceGlideRef.current = false;
          syncEdges(curSh, curCh, finalTop);
        }
      };

      chaseRafRef.current = requestAnimationFrame(step);
    },
    [cancelChase, isCollapsed, recordBookmark, scrollRef, syncEdges, writeScrollTop],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: reset scroll tracking refs on agentId change even when both agents have undefined initialSaved
  useLayoutEffect(() => {
    const bookmark = initialSaved ?? { pinned: true, scrollTop: 0 };
    liveBookmarkRef.current = bookmark;
    stickyRef.current = bookmark.pinned;
    updatePinned(bookmark.pinned);
    setReadingEntryId(bookmark.anchor?.entryId ?? null);
    updateShowJump(false);
    hadPositiveViewportRef.current = false;
    initialSettleUntilRef.current = 0;
    lastUpwardIntentRef.current = 0;
    lastDownwardIntentRef.current = 0;
    programmaticWriteAtRef.current = 0;
    scrollbarDraggingRef.current = false;
    lastScrollHeightRef.current = 0;
    lastClientHeightRef.current = 0;
    lastClientWidthRef.current = 0;
    lastScrollTopRef.current = 0;
    return clearPrependAnchor;
  }, [agentId, initialSaved, clearPrependAnchor, updatePinned, updateShowJump]);

  // Extend the instant bottom-settle window when a cached IndexedDB snapshot upgrades to live network data.
  useLayoutEffect(() => {
    const wasCached = prevCachedRef.current;
    prevCachedRef.current = isCached;
    if (wasCached && !isCached && ready && stickyRef.current) {
      initialSettleUntilRef.current = Date.now() + INITIAL_SETTLE_MS;
    }
  }, [isCached, ready]);

  useLayoutEffect(() => {
    const previous = previousWindowRef.current;
    previousWindowRef.current = windowTurns;
    const el = scrollRef.current;
    if (!previous || previous === windowTurns || !ready || stickyRef.current || isCollapsed(el) || !el) return;
    const isVirtualized = el.dataset.threadVirtualized === "true";
    const active = prependAnchorRef.current;
    if (active) {
      active.virtualized = isVirtualized;
      if (isVirtualized) {
        // TanStack Virtual (`anchorTo: "end"`) already synchronously adjusted scrollOffset / iOS `_holdOffset`
        // before this parent layout effect ran; let it remain the sole scroll writer.
        applyPrependAnchor(el, true);
        settleVirtualizedPrepend(active);
        return;
      }
      if (applyPrependAnchor(el, true)) {
        settleReadingAnchor(active);
        return;
      }
    }
    if (isVirtualized) {
      syncEdges();
      syncJumpVisibility(el);
      return;
    }
    // Tail-only turn updates (streaming/completing/new turns appended at the end) do not shift the
    // top of the document; only restore the saved reading anchor when the leading turn changed.
    if (previous[0]?.id === windowTurns?.[0]?.id) {
      syncEdges();
      syncJumpVisibility(el);
      return;
    }
    const anchor = liveBookmarkRef.current.anchor;
    const next = anchor && offsetForAnchorRef.current?.(anchor);
    if (next === undefined) return;
    const top = writeScrollTop(el, next);
    recordBookmark(false, top, anchor);
    syncEdges();
    syncJumpVisibility(el);
    const restoration: PrependAnchor = {
      prevHeight: el.scrollHeight,
      prevTop: top,
      entry: anchor,
      phase: "settling",
      virtualized: false,
    };
    prependAnchorRef.current = restoration;
    settleReadingAnchor(restoration);
  }, [
    applyPrependAnchor,
    isCollapsed,
    ready,
    recordBookmark,
    scrollRef,
    settleReadingAnchor,
    settleVirtualizedPrepend,
    syncEdges,
    syncJumpVisibility,
    windowTurns,
    writeScrollTop,
  ]);

  // ResizeObserver delivers after layout and before paint. Its first delivery restores
  // a newly visible viewport without forcing style/layout inside the tab click handler.
  useLayoutEffect(() => {
    restorePendingRef.current = true;
    if (!ready) updateShowJump(false);
    if (!ready || tabHidden || !scrollEl) return;
    const hasRo = typeof ResizeObserver !== "undefined";
    let settleFallbackTimer: ReturnType<typeof setTimeout> | null = null;
    const clearSettlingPaintGate = () => {
      if (settleFallbackTimer !== null) {
        clearTimeout(settleFallbackTimer);
        settleFallbackTimer = null;
      }
      if (scrollEl.dataset.scrollSettling !== undefined) {
        delete scrollEl.dataset.scrollSettling;
      }
    };
    // Keep the initial frame invisible until the pre-paint ResizeObserver pass positions scrollTop,
    // preventing a 1-frame flash at scrollTop=0 before jumping to the bottom (especially on Web H5).
    if (hasRo && stickyRef.current) {
      scrollEl.dataset.scrollSettling = "true";
      settleFallbackTimer = setTimeout(clearSettlingPaintGate, SCROLL_SETTLING_FALLBACK_MS);
    }
    let resizeFrame: number | null = null;
    const releaseResizeAnchor = () => {
      resizeFrame = null;
      delete scrollEl.dataset.restoringAnchor;
    };
    // Stopping can remove both the preview and the live strip in one commit.
    // Keep only enough space for the reading position and a short scroll back
    // to the tail. The browser may already have clamped scrollTop during layout.
    const keepReaderInRange = (preview: PreviewSpace, height: number, ch: number, restoring: boolean) => {
      const bookmark = liveBookmarkRef.current;
      const top = scrollEl.scrollTop;
      const clamped = top >= height + preview.space - ch - 1 && bookmark.scrollTop > top + 0.5;
      let target: number | undefined;
      if (clamped || restoring) {
        const anchor = bookmark.anchor;
        target = (anchor && offsetForAnchorRef.current?.(anchor)) ?? bookmark.scrollTop;
      }
      // A smaller viewport can temporarily hide the entire reserve (e.g.
      // opening the keyboard). Only new content can consume it, otherwise
      // closing the keyboard would clamp the reader against the shorter tail.
      const remaining = Math.min(preview.space, preview.height - height);
      const gap = Math.max(
        0,
        lastScrollHeightRef.current - Math.max(ch, lastClientHeightRef.current) - bookmark.scrollTop,
      );
      const end = (target ?? top) + ch + Math.min(gap, REATTACH_PX);
      setPreviewSpace(preview, scrollEl, Math.max(remaining, end - height));
      preview.height = preview.space ? height + preview.space : 0;
      return target;
    };
    const onResize = (entries?: ResizeObserverEntry[]) => {
      if (tabHiddenRef.current || !readyRef.current) return;
      const ch = scrollEl.clientHeight;
      if (ch <= 0) return;
      const resized = lastClientWidthRef.current !== scrollEl.clientWidth || ch !== lastClientHeightRef.current;
      lastClientWidthRef.current = scrollEl.clientWidth;
      hadPositiveViewportRef.current = true;
      const preview = previewRef.current;
      const box = preview && entries?.find((entry) => entry.target === colEl)?.borderBoxSize?.[0];
      let readerTop: number | undefined;
      if (preview && colEl && (box || resized)) {
        const reset = !!disclosureRef.current || (stickyRef.current && isKeyboardAnimating());
        if (!reset && !stickyRef.current && !scrollbarDraggingRef.current && preview.height > 0) {
          // A wider shell can resize the scroller without changing the reading column.
          const height = box?.blockSize ?? preview.height - preview.space;
          readerTop = keepReaderInRange(preview, height, ch, resized || restorePendingRef.current);
        } else if (box) {
          updatePreviewSpace(
            preview,
            colEl,
            scrollEl,
            box.blockSize,
            stickyRef.current && !scrollbarDraggingRef.current,
            resized || reset,
          );
        }
      }
      const sh = scrollEl.scrollHeight;
      if (restorePendingRef.current) {
        restorePendingRef.current = false;
        const pinned = stickyRef.current || sh <= ch + FIT_EPSILON_PX;
        stickyRef.current = pinned;
        updatePinned(pinned);
        if (pinned) initialSettleUntilRef.current = Date.now() + INITIAL_SETTLE_MS;
        const anchor = liveBookmarkRef.current.anchor;
        const anchoredTop = readerTop ?? (anchor && offsetForAnchorRef.current?.(anchor));
        const top = writeScrollTop(
          scrollEl,
          pinned ? sh - ch : (anchoredTop ?? liveBookmarkRef.current.scrollTop),
          sh,
          ch,
        );
        clearSettlingPaintGate();
        recordBookmark(pinned, top, anchor);
        syncEdges(sh, ch, top);
        syncJumpVisibility(scrollEl);
        return;
      }
      clearSettlingPaintGate();
      const activePrepend = prependAnchorRef.current;
      if (activePrepend) {
        // While an older-page fetch is still in flight ("armed"), never prematurely consume or shift
        // the anchor on transient H5 address-bar resizes, loading-pill switches, or tail growth.
        if (activePrepend.phase === "armed" || activePrepend.virtualized) {
          syncEdges(sh, ch, scrollEl.scrollTop);
          syncJumpVisibility(scrollEl, { knownSh: sh, knownCh: ch, knownTop: scrollEl.scrollTop });
          return;
        }
        if (applyPrependAnchor(scrollEl)) {
          syncJumpVisibility(scrollEl);
          return;
        }
      }

      const prevSh = lastScrollHeightRef.current;
      const prevCh = lastClientHeightRef.current;
      lastScrollHeightRef.current = sh;
      lastClientHeightRef.current = ch;

      if (stickyRef.current) {
        if (scrollbarDraggingRef.current || isKeyboardAnimating() || isComposerMorphing()) {
          syncEdges(sh, ch, scrollEl.scrollTop);
          syncJumpVisibility(scrollEl);
          return;
        }
        const maxTop = Math.max(0, sh - ch);
        // Follow an expanding disclosure only until its trigger reaches the readable top edge.
        // Explicitly opening a long trace then takes the same precedence as scrolling up.
        const opening = disclosureRef.current;
        if (opening === "paused" || (opening && (resized || Date.now() > opening.until))) disclosureRef.current = null;
        else if (opening && maxTop > opening.limit) {
          disclosureRef.current = "paused";
          cancelChase();
          cancelPinRaf();
          stickyRef.current = false;
          updatePinned(false);
          const top = writeScrollTop(scrollEl, opening.limit, sh, ch);
          recordBookmark(false, top);
          syncEdges(sh, ch, top);
          syncJumpVisibility(scrollEl);
          return;
        }
        const delta = maxTop - scrollEl.scrollTop;
        const settlingInitial = Date.now() < initialSettleUntilRef.current;
        const incrementalAnchor =
          chaseRafRef.current === null &&
          delta > 0 &&
          delta <= Math.max(computeStreamAnchorPx(ch), Math.ceil(preview?.space ?? 0));
        const kbWriteAt = Number(scrollEl.dataset.kbScrollWriteAt || 0);
        const keyboardResize =
          prevCh > 0 && ch !== prevCh && (getKeyboardState().phase !== "closed" || Date.now() - kbWriteAt <= 160);
        chaseToBottom(settlingInitial || incrementalAnchor || keyboardResize, false, sh, ch);
        syncJumpVisibility(scrollEl);
      } else {
        const bookmark = liveBookmarkRef.current;
        const anchor = bookmark.anchor;
        // Late media above a settled reader can move the row without resizing
        // the viewport. Virtual rows already compensate their own measurements.
        const contentShift =
          sh !== prevSh &&
          scrollEl.dataset.threadVirtualized !== "true" &&
          !scrollbarDraggingRef.current &&
          Math.abs(scrollEl.scrollTop - bookmark.scrollTop) <= 0.5;
        const anchoredTop =
          readerTop ?? (anchor && (resized || contentShift) ? offsetForAnchorRef.current?.(anchor) : undefined);
        // The DOM anchor includes both the new inset and all reflowed rows.
        // Row observers delivered later in this frame should cache their new
        // sizes without moving the reader by the same row deltas again.
        if (
          resized &&
          anchoredTop !== undefined &&
          scrollEl.dataset.threadVirtualized === "true" &&
          resizeFrame === null
        ) {
          scrollEl.dataset.restoringAnchor = "true";
          resizeFrame = requestAnimationFrame(releaseResizeAnchor);
        }
        let effectiveTop: number | undefined;
        if (anchoredTop !== undefined && (resized || Math.abs(anchoredTop - scrollEl.scrollTop) > 0.5)) {
          effectiveTop = writeScrollTop(scrollEl, anchoredTop, sh, ch);
          recordBookmark(false, effectiveTop, anchor);
        }
        const fitsNow = ch > 0 && sh <= ch + FIT_EPSILON_PX;
        const overflowedBefore = prevCh > 0 && prevSh > prevCh + FIT_EPSILON_PX;
        // Only auto-resume a disclosure pause when folding brings the tail back into view.
        // A reader who scrolled away has already cleared the pause and keeps their bookmark.
        const resume = disclosureRef.current === "paused" && sh - ch <= scrollEl.scrollTop + 1;
        if ((fitsNow && overflowedBefore) || resume) {
          disclosureRef.current = null;
          stickyRef.current = true;
          updatePinned(true);
          const top = writeScrollTop(scrollEl, sh - ch, sh, ch);
          recordBookmark(true, top);
          syncJumpVisibility(scrollEl, { knownSh: sh, knownCh: ch, knownTop: top });
          syncEdges(sh, ch, top);
        } else {
          // Pass already-measured dimensions/scrollTop so resize-only growth avoids a read-after-write
          // layout flush immediately after `writeScrollTop`.
          const measuredTop = effectiveTop ?? scrollEl.scrollTop;
          syncJumpVisibility(scrollEl, { deferShow: true, knownSh: sh, knownCh: ch, knownTop: measuredTop });
          syncEdges(sh, ch, measuredTop);
        }
      }
    };
    const stopKeyboardAnim = subscribeKeyboardAnimating((animating) => {
      if (animating || tabHiddenRef.current || !readyRef.current || !stickyRef.current) return;
      const pending = pendingKeyboardChaseRef.current;
      pendingKeyboardChaseRef.current = null;
      const ch = scrollEl.clientHeight;
      if (ch <= 0) return;
      const sh = scrollEl.scrollHeight;
      const delta = Math.max(0, sh - ch) - scrollEl.scrollTop;
      if (pending || delta > 1) {
        const instant = Boolean(pending?.instant) || (delta > 0 && delta <= computeStreamAnchorPx(ch));
        chaseToBottom(instant, Boolean(pending?.forceGlide), sh, ch);
        syncJumpVisibility(scrollEl);
      }
    });
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(onResize) : null;
    if (ro) {
      ro.observe(scrollEl);
      if (colEl) ro.observe(colEl);
    } else {
      onResize();
    }
    return () => {
      stopKeyboardAnim();
      clearSettlingPaintGate();
      if (resizeFrame !== null) {
        cancelAnimationFrame(resizeFrame);
        releaseResizeAnchor();
      }
      ro?.disconnect();
      cancelPinRaf();
      cancelChase();
      cancelJumpShowTimer();
    };
  }, [
    applyPrependAnchor,
    cancelChase,
    cancelJumpShowTimer,
    cancelPinRaf,
    chaseToBottom,
    colEl,
    ready,
    recordBookmark,
    scrollEl,
    syncEdges,
    syncJumpVisibility,
    tabHidden,
    updatePinned,
    updateShowJump,
    writeScrollTop,
  ]);

  // Direction-aware user-scroll & passive listeners:
  // - Never fights upward scroll gestures (even within REATTACH_PX of bottom).
  // - Never falsely detaches when streaming/images/cards grow height or when scrolling downward.
  // - Never silently re-pins a detached reader when content shrinks (e.g. turn fold).
  useEffect(() => {
    const el = scrollEl;
    if (!el || tabHidden) return;

    const markUpwardIntent = () => {
      disclosureRef.current = null;
      lastUpwardIntentRef.current = Date.now();
    };

    const markDownwardIntent = () => {
      disclosureRef.current = null;
      restorePendingRef.current = false;
      lastDownwardIntentRef.current = Date.now();
      lastUpwardIntentRef.current = 0;
      // A very short viewport can exhaust the reserve. A downward gesture at
      // the physical end will not produce a scroll event to reattach us.
      if (!stickyRef.current && previewRef.current?.space && el.scrollHeight - el.clientHeight - el.scrollTop <= 1) {
        stickyRef.current = true;
        updatePinned(true);
        recordBookmark(true, el.scrollTop);
      }
    };

    const detachByUser = () => {
      markUpwardIntent();
      restorePendingRef.current = false;
      initialSettleUntilRef.current = 0;
      const ch = el.clientHeight;
      const sh = el.scrollHeight;
      const maxTop = Math.max(0, sh - ch);
      lastScrollHeightRef.current = sh;
      lastClientHeightRef.current = ch;
      lastScrollTopRef.current = Math.max(0, Math.min(maxTop, el.scrollTop));
      if (sh <= ch + FIT_EPSILON_PX) return;
      stickyRef.current = false;
      updatePinned(false);
      cancelChase();
      cancelPinRaf();
      syncJumpVisibility(el);
    };

    // Measure once, before React mounts the body. Keyboard activations also dispatch a click.
    const onDisclosure = (event: MouseEvent) => {
      if (!stickyRef.current || !(event.target instanceof Element)) return;
      disclosureRef.current = null;
      const trigger = event.target.closest(
        'button:is(.compact-pill, .act-line, .tool, .q-answered-sum)[aria-expanded="false"]',
      );
      if (!trigger) return;
      const viewport = el.getBoundingClientRect();
      const offset = (trigger.getBoundingClientRect().top - viewport.top) / threadScrollScale(el, viewport.height);
      const inset = Math.max(28, Number.parseFloat(getComputedStyle(el).scrollPaddingTop) || 0);
      disclosureRef.current = {
        limit: el.scrollTop + Math.max(0, offset - inset),
        until: Date.now() + USER_SCROLL_INTENT_MS,
      };
    };

    const onWheel = (e: WheelEvent) => {
      // Ignore horizontal-dominant gestures (e.g. scrolling wide code blocks or tables sideways) and sub-pixel noise.
      if (Math.abs(e.deltaY) < 0.5 || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
      if (canNestedScrollConsumeY(e.target, el, e.deltaY)) return;
      if (e.deltaY < 0) {
        detachByUser();
      } else if (e.deltaY > 0) {
        markDownwardIntent();
      }
    };

    const onTouchStart = (e: TouchEvent) => {
      const touch = e.touches[0];
      touchYRef.current = touch?.clientY ?? null;
      touchXRef.current = touch?.clientX ?? null;
      touchStartYRef.current = touch?.clientY ?? null;
      touchStartXRef.current = touch?.clientX ?? null;
      touchDismissedKbRef.current = false;
    };

    const onTouchMove = (e: TouchEvent) => {
      const touch = e.touches[0];
      const y = touch?.clientY;
      const x = touch?.clientX;
      if (y === undefined || touchYRef.current === null) return;
      const dy = y - touchYRef.current;
      const dx = x !== undefined && touchXRef.current !== null ? x - touchXRef.current : 0;
      // Ignore horizontal-dominant gestures (table/code swipe or edge swipe-back) and nested scrollers.
      if (Math.abs(dy) >= Math.abs(dx)) {
        // Dragging finger down (dy > 0) scrolls viewport up (scrollDeltaY < 0); dragging up scrolls down.
        const scrollDeltaY = -dy;
        if (!canNestedScrollConsumeY(e.target, el, scrollDeltaY)) {
          if (dy > 2) detachByUser();
          else if (dy < -2) markDownwardIntent();
        }
      }
      // Interactive scroll-down-to-dismiss-keyboard when dragging downward through messages.
      if (
        !touchDismissedKbRef.current &&
        touchStartYRef.current !== null &&
        touchStartXRef.current !== null &&
        x !== undefined
      ) {
        const scrollDismiss = shellRef.current?.ui?.getState?.().prefs.scrollDismissKeyboard ?? true;
        if (scrollDismiss && getKeyboardState().open) {
          const dyFromStart = y - touchStartYRef.current;
          const dxFromStart = Math.abs(x - touchStartXRef.current);
          const hasSelection = Boolean(globalThis.getSelection?.()?.toString().trim());
          if (!hasSelection && dyFromStart > 28 && dyFromStart > dxFromStart * 1.3) {
            touchDismissedKbRef.current = true;
            const active = document.activeElement as HTMLElement | null;
            active?.blur?.();
          }
        }
      }
      touchYRef.current = y;
      if (x !== undefined) touchXRef.current = x;
    };

    const onTouchEnd = () => {
      touchYRef.current = null;
      touchXRef.current = null;
      touchStartYRef.current = null;
      touchStartXRef.current = null;
      touchDismissedKbRef.current = false;
    };

    const onPointerDown = (e: PointerEvent) => {
      // Only detect desktop scrollbar drag for mouse pointers on actually scrollable threads.
      if (e.pointerType !== "mouse") return;
      if (el.scrollHeight <= el.clientHeight + FIT_EPSILON_PX) return;
      const rect = el.getBoundingClientRect();
      const scrollbarZone = Math.max(20, el.offsetWidth - el.clientWidth);
      if (e.clientX >= rect.right - scrollbarZone) {
        initialSettleUntilRef.current = 0;
        restorePendingRef.current = false;
        disclosureRef.current = null;
        scrollbarDraggingRef.current = true;
        cancelChase();
        cancelPinRaf();
      }
    };

    const onPointerEnd = () => {
      if (!scrollbarDraggingRef.current) return;
      scrollbarDraggingRef.current = false;
      if (isCollapsed(el)) return;
      const ch = el.clientHeight;
      const maxTop = Math.max(0, el.scrollHeight - ch);
      const top = Math.max(0, Math.min(maxTop, el.scrollTop));
      const gap = Math.max(0, maxTop - top);
      const upwardIntent = Date.now() - lastUpwardIntentRef.current <= USER_SCROLL_INTENT_MS;
      if (!stickyRef.current && gap <= REATTACH_PX && !upwardIntent) {
        stickyRef.current = true;
        updatePinned(true);
        recordBookmark(true, top);
      }
      syncJumpVisibility(el);
    };

    const keyHost = el.closest(".conv") ?? stageRef.current ?? el;
    const onKeyDown = (e: Event) => {
      const ke = e as KeyboardEvent;
      const isUp = UPWARD_KEYS.has(ke.key);
      const isDown = DOWNWARD_KEYS.has(ke.key);
      if (!isUp && !isDown) return;
      // Switching tabs should not detach a thread that's following new messages.
      if (isTabSwitchShortcut(ke, shellRef.current?.ui?.getState?.().prefs.shortcuts)) return;
      const target = ke.target as HTMLElement | null;
      const isEditable =
        !!target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable ||
          !!target.closest?.('[contenteditable="true"]'));
      if (isEditable && !(ke.metaKey || ke.ctrlKey)) return;
      if (isUp) {
        detachByUser();
      } else {
        markDownwardIntent();
      }
    };

    const onScroll = () => {
      if (tabHiddenRef.current || restorePendingRef.current) return;
      const ch = el.clientHeight;
      if (ch > 0) hadPositiveViewportRef.current = true;
      else if (hadPositiveViewportRef.current) return;
      const sh = el.scrollHeight;
      const maxTop = Math.max(0, sh - ch);
      // Clamp to [0, maxTop] so macOS elastic rubber-band overscroll never synthesizes fake movement.
      const top = Math.max(0, Math.min(maxTop, el.scrollTop));
      syncEdges(sh, ch, top);
      const prepend = prependAnchorRef.current;
      if (prepend) {
        const nowPrepend = Date.now();
        const virtWriteAt = Number(el.dataset.virtScrollWriteAt || 0);
        const recentProg =
          nowPrepend - programmaticWriteAtRef.current <= PROGRAMMATIC_SCROLL_WINDOW_MS ||
          (virtWriteAt > 0 && nowPrepend - virtWriteAt <= PROGRAMMATIC_SCROLL_WINDOW_MS);
        lastScrollTopRef.current = top;
        lastScrollHeightRef.current = sh;
        lastClientHeightRef.current = ch;
        if (prepend.phase === "armed") {
          // The reader may keep scrolling while the older page is on the wire (before commit).
          if (!recentProg) {
            prepend.prevHeight = sh;
            prepend.prevTop = top;
            prepend.entry = captureReadingAnchor(el);
          }
          syncJumpVisibility(el, { knownSh: sh, knownCh: ch, knownTop: top });
        } else if (prepend.virtualized) {
          syncJumpVisibility(el, { knownSh: sh, knownCh: ch, knownTop: top });
        } else if (Math.abs(top - prepend.prevTop) > 0.5) {
          // After commit (during non-virtual measurement settle frames), fold user scroll
          // delta into the reading offset so late measurements compensate ONLY layout shift
          // without yanking back or freezing ongoing trackpad/touch momentum.
          const userDelta = top - prepend.prevTop;
          prepend.prevTop = top;
          if (prepend.entry) {
            prepend.entry = { ...prepend.entry, offset: prepend.entry.offset - userDelta };
          }
        }
        return;
      }

      const now = Date.now();
      const gap = Math.max(0, maxTop - top);

      const prevTop = lastScrollTopRef.current;
      const prevSh = lastScrollHeightRef.current;
      const prevCh = lastClientHeightRef.current;
      const prevMaxTop = Math.max(0, prevSh - prevCh);
      // Browser clamping when maxTop shrinks (turn fold, composer shrink, window grow) is not upward scrolling.
      const maxTopShrank = prevCh > 0 && maxTop < prevMaxTop - 0.5;
      const clampedByShrink = maxTopShrank && top < prevTop - 0.5 && top >= maxTop - 2;
      // A layout read can deliver this scroll before the column observer.
      // Keep its pre-clamp bookmark and distance from the bottom intact.
      if (clampedByShrink && !stickyRef.current && previewRef.current?.height && !scrollbarDraggingRef.current) return;
      lastScrollTopRef.current = top;
      lastScrollHeightRef.current = sh;
      lastClientHeightRef.current = ch;

      const movedUp = !clampedByShrink && top < prevTop - 0.5;
      const movedDown = top > prevTop + 0.5;
      const fitsInViewport = ch > 0 && maxTop <= FIT_EPSILON_PX;
      const contentGrew = sh > prevSh + 1;
      const kbWriteAt = Number(el.dataset.kbScrollWriteAt || 0);
      const virtWriteAt = Number(el.dataset.virtScrollWriteAt || 0);
      const isProgrammatic =
        now - programmaticWriteAtRef.current <= PROGRAMMATIC_SCROLL_WINDOW_MS ||
        (kbWriteAt > 0 && now - kbWriteAt <= PROGRAMMATIC_SCROLL_WINDOW_MS) ||
        (virtWriteAt > 0 && now - virtWriteAt <= PROGRAMMATIC_SCROLL_WINDOW_MS);

      if (scrollbarDraggingRef.current) {
        if (movedUp) {
          lastUpwardIntentRef.current = now;
          lastDownwardIntentRef.current = 0;
        } else if (movedDown) {
          lastDownwardIntentRef.current = now;
          lastUpwardIntentRef.current = 0;
        }
      }

      const upwardIntent = now - lastUpwardIntentRef.current <= USER_SCROLL_INTENT_MS;
      const downwardIntent =
        (scrollbarDraggingRef.current && !movedUp) || now - lastDownwardIntentRef.current <= USER_SCROLL_INTENT_MS;

      if (!stickyRef.current) {
        // Rotation can deliver a delayed virtualizer scroll in the new layout
        // before ResizeObserver restores the row. Keep the pre-rotation anchor
        // through that event, even if the programmatic write window expired.
        if (
          !upwardIntent &&
          !downwardIntent &&
          !scrollbarDraggingRef.current &&
          liveBookmarkRef.current.anchor &&
          el.dataset.threadVirtualized === "true" &&
          lastClientWidthRef.current > 0 &&
          lastClientWidthRef.current !== el.clientWidth
        ) {
          return;
        }
        if (fitsInViewport) {
          stickyRef.current = true;
          updatePinned(true);
        } else if (
          gap <= REATTACH_PX &&
          !upwardIntent &&
          !movedUp &&
          ((movedDown && !isProgrammatic) || downwardIntent)
        ) {
          // Re-attach ONLY when the user intentionally reaches the bottom —
          // never when starting an upward scroll gesture near bottom or when a turn folds/shrinks above.
          stickyRef.current = true;
          updatePinned(true);
        } else {
          updatePinned(false);
        }
      } else if (gap <= REATTACH_PX) {
        if (!upwardIntent || fitsInViewport) {
          updatePinned(true);
        }
      } else if (chaseRafRef.current === null) {
        // A preview can fold and be replaced between scroll events. Only the
        // distance from the previous bottom can be attributed to an unobserved
        // gesture. Wheel, touch, keyboard and scrollbar intent still win immediately.
        const inferredUp = movedUp && !isProgrammatic && prevMaxTop - top > DETACH_PX;
        const userMovedUp = upwardIntent || (scrollbarDraggingRef.current && movedUp) || inferredUp;
        if (userMovedUp && (gap > DETACH_PX || (upwardIntent && gap > REATTACH_PX))) {
          stickyRef.current = false;
          updatePinned(false);
        } else if (!userMovedUp && !isKeyboardAnimating() && (gap > DETACH_PX || contentGrew)) {
          const incrementalAnchor = gap > 0 && gap <= computeStreamAnchorPx(ch);
          chaseToBottom(incrementalAnchor, false, sh, ch);
        }
      }

      syncJumpVisibility(el, { knownSh: sh, knownCh: ch, knownTop: top });
      // A read-back of our own anchor write has already been bookmarked.
      // Recapturing it at a rounded scrollTop accumulates drift across resizes.
      const bookmark = liveBookmarkRef.current;
      if (!stickyRef.current && isProgrammatic && bookmark.anchor && Math.abs(top - bookmark.scrollTop) <= 0.5) return;
      scheduleScrollBookmark(stickyRef.current, top);
    };

    el.addEventListener("click", onDisclosure, true);
    el.addEventListener("wheel", onWheel, { passive: true });
    el.addEventListener("touchstart", onTouchStart, { passive: true });
    el.addEventListener("touchmove", onTouchMove, { passive: true });
    el.addEventListener("touchend", onTouchEnd, { passive: true });
    el.addEventListener("touchcancel", onTouchEnd, { passive: true });
    el.addEventListener("pointerdown", onPointerDown, { passive: true });
    el.addEventListener("scroll", onScroll, { passive: true });
    keyHost.addEventListener("keydown", onKeyDown, { passive: true });
    window.addEventListener("pointerup", onPointerEnd, { passive: true });
    window.addEventListener("pointercancel", onPointerEnd, { passive: true });

    return () => {
      cancelBookmarkTimer();
      disclosureRef.current = null;
      el.removeEventListener("click", onDisclosure, true);
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("touchstart", onTouchStart);
      el.removeEventListener("touchmove", onTouchMove);
      el.removeEventListener("touchend", onTouchEnd);
      el.removeEventListener("touchcancel", onTouchEnd);
      el.removeEventListener("pointerdown", onPointerDown);
      el.removeEventListener("scroll", onScroll);
      keyHost.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("pointerup", onPointerEnd);
      window.removeEventListener("pointercancel", onPointerEnd);
    };
  }, [
    cancelBookmarkTimer,
    cancelChase,
    cancelPinRaf,
    chaseToBottom,
    isCollapsed,
    recordBookmark,
    scheduleScrollBookmark,
    scrollEl,
    syncEdges,
    syncJumpVisibility,
    tabHidden,
    updatePinned,
  ]);

  const pinToLatest = useCallback(() => {
    disclosureRef.current = null;
    clearPrependAnchor();
    lastUpwardIntentRef.current = 0;
    initialSettleUntilRef.current = 0;
    stickyRef.current = true;
    updatePinned(true);
    cancelJumpShowTimer();
    updateShowJump(false);
    cancelPinRaf();
    pinRafRef.current = requestAnimationFrame(() => {
      pinRafRef.current = null;
      const el = scrollRef.current;
      if (!el || isCollapsed(el)) return;
      const ch = el.clientHeight;
      const sh = el.scrollHeight;
      const delta = Math.max(0, sh - ch) - el.scrollTop;
      // Anchor short tail sends (e.g. a new user bubble while already at/near bottom) in 1 frame
      // so the scroll never collides with an active compact-composer or keyboard transition.
      chaseToBottom(delta <= computeStreamAnchorPx(ch), false, sh, ch);
    });
  }, [
    cancelJumpShowTimer,
    cancelPinRaf,
    chaseToBottom,
    clearPrependAnchor,
    isCollapsed,
    scrollRef,
    updatePinned,
    updateShowJump,
  ]);

  const jumpToLatest = useCallback(() => {
    disclosureRef.current = null;
    clearPrependAnchor();
    const el = scrollRef.current;
    lastUpwardIntentRef.current = 0;
    initialSettleUntilRef.current = 0;
    stickyRef.current = true;
    updatePinned(true);
    cancelJumpShowTimer();
    updateShowJump(false);
    cancelPinRaf();
    if (!el || isCollapsed(el)) return;
    if (prefersReducedMotion()) {
      cancelChase();
      const top = writeScrollTop(el, el.scrollHeight);
      recordBookmark(true, top);
      syncEdges();
      return;
    }
    // Always use our damped rAF chase so chaseRafRef stays active across any distance
    // (never re-detaching sticky-follow mid-jump) and tracks live streaming growth cleanly.
    chaseToBottom(false, true);
  }, [
    cancelChase,
    cancelJumpShowTimer,
    cancelPinRaf,
    chaseToBottom,
    clearPrependAnchor,
    isCollapsed,
    recordBookmark,
    scrollRef,
    syncEdges,
    updatePinned,
    updateShowJump,
    writeScrollTop,
  ]);

  const detachForNavigation = useCallback(() => {
    clearPrependAnchor();
    stickyRef.current = false;
    restorePendingRef.current = false;
    initialSettleUntilRef.current = 0;
    lastUpwardIntentRef.current = Date.now();
    lastDownwardIntentRef.current = 0;
    programmaticWriteAtRef.current = Date.now();
    cancelChase();
    cancelPinRaf();
    updatePinned(false);
    const el = scrollRef.current;
    if (el && !isCollapsed(el)) {
      const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
      lastScrollTopRef.current = Math.max(0, Math.min(maxTop, el.scrollTop));
      lastScrollHeightRef.current = el.scrollHeight;
      lastClientHeightRef.current = el.clientHeight;
      recordBookmark(false, el.scrollTop);
      liveBookmarkRef.current = { pinned: false, scrollTop: el.scrollTop };
      syncEdges();
      syncJumpVisibility(el);
    } else {
      cancelJumpShowTimer();
      updateShowJump(false);
    }
  }, [
    cancelChase,
    cancelJumpShowTimer,
    cancelPinRaf,
    clearPrependAnchor,
    isCollapsed,
    recordBookmark,
    scrollRef,
    syncEdges,
    syncJumpVisibility,
    updatePinned,
    updateShowJump,
  ]);

  const beginPrependAnchor = useCallback(() => {
    restorePendingRef.current = false;
    const el = scrollRef.current;
    cancelChase();
    cancelPinRaf();
    clearPrependAnchor();
    initialSettleUntilRef.current = 0;
    if (!el) return () => {};
    stickyRef.current = false;
    const anchor: PrependAnchor = {
      prevHeight: el.scrollHeight,
      prevTop: el.scrollTop,
      entry: captureReadingAnchor(el),
      phase: "armed",
      virtualized: el.dataset.threadVirtualized === "true",
    };
    prependAnchorRef.current = anchor;
    return (commit = true) => {
      if (prependAnchorRef.current !== anchor) return;
      if (!commit) {
        clearPrependAnchor();
        return;
      }
      if (anchor.phase !== "armed") return;
      const cur = scrollRef.current;
      anchor.virtualized = cur?.dataset.threadVirtualized === "true";
      if (anchor.virtualized) {
        if (cur && !isCollapsed(cur)) {
          applyPrependAnchor(cur, true);
        }
        settleVirtualizedPrepend(anchor);
        return;
      }
      if (cur && !isCollapsed(cur)) {
        applyPrependAnchor(cur, true);
      }
      settleReadingAnchor(anchor);
    };
  }, [
    applyPrependAnchor,
    cancelChase,
    cancelPinRaf,
    clearPrependAnchor,
    isCollapsed,
    scrollRef,
    settleReadingAnchor,
    settleVirtualizedPrepend,
  ]);

  return {
    stageRef,
    scrollRef,
    colRef,
    pinned,
    showJump,
    readingEntryId,
    pinToLatest,
    jumpToLatest,
    detachForNavigation,
    beginPrependAnchor,
  };
}

export interface ThreadArrivalState {
  freshIds: Set<string>;
  prependedIds: Set<string>;
}

/**
 * Tracks entry IDs that arrive LIVE vs. older pages prepended via history pagination:
 * - While `isCached` is true (IndexedDB pre-hydration on Web H5), entries absorb silently into baseline
 *   so the subsequent network refresh never replays entrance animations across catch-up messages.
 * - Older turns prepended before the first known entry are excluded from `freshIds` and briefly exposed
 *   in `prependedIds` (~260ms) for a pure-opacity unveil with zero vertical translation.
 * - Newly arriving tail entries return in `freshIds` for one arrival window (~900ms), then retire to baseline.
 * - Ref mutations happen strictly inside `useEffect` so React StrictMode double-renders never swallow arrivals.
 */
export function useThreadArrivals(
  agentId: string,
  ready: boolean,
  entryIds: readonly string[],
  isCached = false,
): ThreadArrivalState {
  const [freshEpoch, setFreshEpoch] = useState(0);
  const seenRef = useRef<{
    agentId: string;
    liveCaptured: boolean;
    baseline: Set<string>;
    fresh: Set<string>;
    prepended: Set<string>;
    expiresAt: Map<string, number>;
    prependedExpiresAt: Map<string, number>;
  }>({
    agentId,
    liveCaptured: false,
    baseline: new Set(),
    fresh: new Set(),
    prepended: new Set(),
    expiresAt: new Map(),
    prependedExpiresAt: new Map(),
  });
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Pure render computation: read-only against seenRef (zero mutation during render).
  const { freshIds, prependedIds, newlyPrepended } = useMemo(() => {
    void freshEpoch;
    const st = seenRef.current;
    if (!ready || isCached || st.agentId !== agentId || !st.liveCaptured) {
      return { freshIds: EMPTY_FRESH_SET, prependedIds: EMPTY_FRESH_SET, newlyPrepended: [] as string[] };
    }
    // Locate the first already-known ID so older turns prepended before it are classified as history, not live arrivals.
    let firstKnownIdx = -1;
    for (let i = 0; i < entryIds.length; i++) {
      const id = entryIds[i] as string;
      if (st.baseline.has(id) || st.fresh.has(id)) {
        firstKnownIdx = i;
        break;
      }
    }
    const prepended: string[] = [];
    let hasNewLive = false;
    for (let i = 0; i < entryIds.length; i++) {
      const id = entryIds[i] as string;
      if (st.baseline.has(id) || st.fresh.has(id)) continue;
      if (firstKnownIdx > 0 && i < firstKnownIdx) {
        prepended.push(id);
      } else {
        hasNewLive = true;
      }
    }
    let nextFresh = st.fresh;
    if (hasNewLive) {
      nextFresh = new Set(st.fresh);
      for (let i = 0; i < entryIds.length; i++) {
        const id = entryIds[i] as string;
        if (st.baseline.has(id) || st.fresh.has(id)) continue;
        if (firstKnownIdx > 0 && i < firstKnownIdx) continue;
        nextFresh.add(id);
      }
    }
    let nextPrepended = st.prepended;
    if (prepended.length > 0) {
      nextPrepended = new Set(st.prepended);
      for (const id of prepended) nextPrepended.add(id);
    }
    return { freshIds: nextFresh, prependedIds: nextPrepended, newlyPrepended: prepended };
  }, [agentId, entryIds, freshEpoch, isCached, ready]);

  useEffect(() => {
    const clearExpiryTimer = () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };

    const scheduleNextExpiry = () => {
      clearExpiryTimer();
      const st = seenRef.current;
      if (st.expiresAt.size === 0 && st.prependedExpiresAt.size === 0) return;
      let earliest = Number.POSITIVE_INFINITY;
      for (const ts of st.expiresAt.values()) {
        if (ts < earliest) earliest = ts;
      }
      for (const ts of st.prependedExpiresAt.values()) {
        if (ts < earliest) earliest = ts;
      }
      const delay = Math.max(16, earliest - Date.now());
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        const cur = seenRef.current;
        const now = Date.now();
        let changed = false;
        if (cur.expiresAt.size > 0) {
          const remaining = new Set(cur.fresh);
          for (const [id, ts] of [...cur.expiresAt.entries()]) {
            if (ts <= now) {
              cur.expiresAt.delete(id);
              cur.baseline.add(id);
              if (remaining.delete(id)) changed = true;
            }
          }
          cur.fresh = remaining;
        }
        if (cur.prependedExpiresAt.size > 0) {
          const remainingPrep = new Set(cur.prepended);
          for (const [id, ts] of [...cur.prependedExpiresAt.entries()]) {
            if (ts <= now) {
              cur.prependedExpiresAt.delete(id);
              if (remainingPrep.delete(id)) changed = true;
            }
          }
          cur.prepended = remainingPrep;
        }
        if (changed) {
          setFreshEpoch((v) => v + 1);
        }
        scheduleNextExpiry();
      }, delay);
    };

    if (seenRef.current.agentId !== agentId) {
      clearExpiryTimer();
      seenRef.current = {
        agentId,
        liveCaptured: false,
        baseline: new Set(),
        fresh: new Set(),
        prepended: new Set(),
        expiresAt: new Map(),
        prependedExpiresAt: new Map(),
      };
    }
    const st = seenRef.current;
    if (!ready) return;
    if (isCached) {
      // Absorb cached snapshot entries into baseline without locking live capture yet.
      for (const id of entryIds) st.baseline.add(id);
      return;
    }
    if (!st.liveCaptured) {
      st.liveCaptured = true;
      for (const id of entryIds) st.baseline.add(id);
      return;
    }
    const now = Date.now();
    let needsSchedule = false;
    if (newlyPrepended.length > 0) {
      const expireAt = now + PREPEND_UNVEIL_TTL_MS;
      for (const id of newlyPrepended) {
        st.baseline.add(id);
        if (!st.prependedExpiresAt.has(id)) {
          st.prependedExpiresAt.set(id, expireAt);
        }
      }
      st.prepended = prependedIds;
      needsSchedule = true;
    }
    if (freshIds !== st.fresh && freshIds !== EMPTY_FRESH_SET) {
      const expireAt = now + FRESH_ARRIVAL_TTL_MS;
      for (const id of freshIds) {
        if (!st.fresh.has(id) && !st.expiresAt.has(id)) {
          st.expiresAt.set(id, expireAt);
        }
      }
      st.fresh = freshIds;
      needsSchedule = true;
    }
    if (needsSchedule) scheduleNextExpiry();
  }, [agentId, entryIds, freshIds, isCached, newlyPrepended, prependedIds, ready]);

  useEffect(
    () => () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    },
    [],
  );

  return { freshIds, prependedIds };
}

/** Convenience wrapper returning only live-arrival IDs. */
export function useLiveArrivals(
  agentId: string,
  ready: boolean,
  entryIds: readonly string[],
  isCached = false,
): Set<string> {
  return useThreadArrivals(agentId, ready, entryIds, isCached).freshIds;
}
