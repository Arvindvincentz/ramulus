import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { findDockThread, threadContentHeight } from "../shell/dock-thread.ts";
import { getKeyboardState, type KeyboardState, subscribeKeyboard } from "../shell/keyboard.ts";
import {
  bumpComposerMorphCount,
  isKeyboardAnimating,
  type MorphFinishOptions,
  registerPendingMorphFinish,
  setActiveDockMorph,
  subscribeKeyboardAnimating,
  syncDismissal,
} from "../shell/keyboard-anim-state.ts";
import { isShellResizing, subscribeShellResizing } from "../shell/resize-phase.ts";
import { prefersReducedMotion } from "./use-smooth-stream.ts";

// Move the fixed phone actions as a unit. Only desktop bars mix them
// with controls that need to fade away when the editor folds.
const persistentControls =
  'textarea, .composer-editor-wrap, [data-composer-add], .cbar[data-mobile="true"] > .r, .voice-btn, .send, .send-split, .stopb';
const toolbarControls = '.cbar > .l > *, .cbar:not([data-mobile="true"]) > .r > *';
const openOverlay = '[aria-expanded="true"]:not([data-composer-rest-action])';

// A shortcut exclusive to the folded row must keep its focus and its anchor
// while the picker is open. Expanding here would hide the focused button.
function wantsEditor(composer: HTMLElement, expandOnFocus: boolean) {
  const active = document.activeElement;
  return (
    (expandOnFocus && active && composer.contains(active) && !active.closest("[data-composer-rest-action]")) ||
    !!composer.querySelector(openOverlay)
  );
}
const KB_BLUR_DEFER_MS = 170;

function isDismissing(kb: KeyboardState) {
  return kb.phase === "closing" && (kb.targetHeight === 0 || !kb.open);
}

// CSS minification turns 300ms into .3s. Web Animations expects milliseconds.
function milliseconds(value: string) {
  const time = value.trim();
  return Number.parseFloat(time) * (time.endsWith("ms") ? 1 : 1000);
}

/** Collect all visible siblings sitting above `.composer` inside `.dock-in` (e.g. `.queue-strip`, `.qdock`, `.goal-dock`, `.outbox-bar`, `.companion-composer-notices`). */
function findDockAboveSiblings(composer: HTMLElement): HTMLElement[] {
  const parent = composer.parentElement;
  if (!parent || !parent.classList.contains("dock-in")) return [];
  const siblings: HTMLElement[] = [];
  let node = composer.previousElementSibling;
  while (node) {
    if (node instanceof HTMLElement) siblings.push(node);
    node = node.previousElementSibling;
  }
  return siblings;
}

interface Motion {
  stop: (opts?: MorphFinishOptions) => void;
  rest: ReturnType<typeof measureShape>;
}

// Follow the first line, not the wrapper's corner. Resting text is centered in a
// taller line box, and the empty editor paints its placeholder at a separate inset.
function firstLineOrigin(el: HTMLElement) {
  const field = el.querySelector(".composer-editor") ?? el;
  const placeholder = field.matches('[data-empty="true"]');
  const style = getComputedStyle(field, placeholder ? "::before" : null);
  const zoom = Number(style.getPropertyValue("--css-zoom")) || 1;
  const left = Number.parseFloat(placeholder ? style.left : style.paddingLeft) || 0;
  const top = Number.parseFloat(placeholder ? style.top : style.paddingTop) || 0;
  const line = Number.parseFloat(style.lineHeight) || 0;
  return { x: left * zoom, y: (top + line / 2) * zoom, bottom: (top + line) * zoom };
}

function measureShape(box: HTMLElement) {
  const surface = box.querySelector<HTMLElement>(".composer-surface") ?? box;
  const rect = surface.getBoundingClientRect();
  const upperRect = box.querySelector(".composer-surface-top")?.getBoundingClientRect();
  const top = upperRect?.top ?? rect.top;
  const liveRect = upperRect ?? rect;
  const dock = box.closest<HTMLElement>(".dock");
  const dockRect = dock?.getBoundingClientRect();
  // Anchor measurements to `.dock`'s bottom edge so bottom-pinned composers bloom upward
  // from their resting floor without upward frame-0 jumps, and remain invariant under simultaneous
  // GPU keyboard lifts on `.dock`.
  const originLeft = dockRect ? dockRect.left : 0;
  const originBottom = dockRect ? dockRect.bottom : 0;
  const controls = new Map(
    [...box.querySelectorAll<HTMLElement>(persistentControls)]
      .filter((el) => el.getClientRects().length && !el.parentElement?.closest(persistentControls))
      .map((el) => {
        const r = el.getBoundingClientRect();
        const line = el.matches("textarea, .composer-editor-wrap") ? firstLineOrigin(el) : null;
        return [
          el,
          {
            firstLineBottom: line?.bottom,
            x: r.left + (line?.x ?? r.width / 2) - originLeft,
            y: r.top + (line?.y ?? r.height / 2) - originBottom,
            width: r.width,
            height: r.height,
          },
        ] as const;
      }),
  );
  return {
    // Only the skin compresses at the tip of a reversal. Reserve the actual
    // layout box so that the pinned thread never moves by the scale delta.
    layoutHeight: box.getBoundingClientRect().height || rect.height,
    width: liveRect.width,
    centerX: liveRect.left + liveRect.width / 2 - originLeft,
    bottom: rect.bottom - originBottom,
    height: rect.bottom - top,
    controls,
  };
}

export interface UseCompactComposerOptions {
  /** Keep the composer in compact capsule mode across all container dimensions whenever `enabled` is true. */
  alwaysCompact?: boolean | undefined;
  /** Expand when an editor/control receives focus. Set false for composers that expand from content overflow instead. */
  expandOnFocus?: boolean | undefined;
  /** Keep a multiline draft expanded after it has outgrown the resting capsule. */
  forceExpanded?: boolean | undefined;
  /** Reset expansion back to the resting capsule whenever this key changes (e.g. switching Companions). */
  resetKey?: string | undefined;
  /** Fired once whenever a resting compact capsule transitions into its expanded state. */
  onExpand?: (() => void) | undefined;
}

const FOLDED_CARET_LOCK_TTL_MS = 1000;

function isComposerEditorElement(el: Element | null): boolean {
  return Boolean(el?.closest(".composer-editor, .composer-editor-pm, textarea"));
}

export interface FoldedDraftCaretLock {
  /** Call from `.composer`'s `onPointerDown` / `onMouseDown` to detect a tap directly on a folded draft. */
  armFromPointer: (target: EventTarget | null) => void;
  /** Call from `.composer`'s `onPointerCancel` to clear an aborted touch gesture. */
  cancelPointer: () => void;
  /** Call when a resting capsule expands so an existing folded draft locks its caret & scroll to the end. */
  onExpand: () => void;
  /** Call from `.composer`'s `onClick`; returns true if a folded-draft caret lock was consumed. */
  consumeClick: (target: EventTarget | null) => boolean;
  /** Call on editor text edits or blur so subsequent interactions never relocate the caret. */
  disarm: () => void;
}

/**
 * Locks the caret and inner scroll position to the end of an existing draft when expanding a
 * resting single-line composer capsule (even when tapping directly on the clipped line-1 preview),
 * while leaving normal tap-to-place-caret editing completely untouched once already expanded.
 */
export function useFoldedDraftCaretLock({
  isRestingCapsule,
  getText,
  focusEnd,
}: {
  isRestingCapsule: () => boolean;
  getText: () => string;
  focusEnd: () => void;
}): FoldedDraftCaretLock {
  const cbRef = useRef({ isRestingCapsule, getText, focusEnd });
  cbRef.current = { isRestingCapsule, getText, focusEnd };
  const lockRef = useRef<{ text: string; viaPointer: boolean; armedAt: number } | null>(null);
  const rafRef = useRef<number | null>(null);

  const clearRaf = useCallback(() => {
    if (rafRef.current !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
  }, []);

  const disarm = useCallback(() => {
    clearRaf();
    lockRef.current = null;
  }, [clearRaf]);

  useEffect(() => disarm, [disarm]);

  const readActiveLock = useCallback(() => {
    const lock = lockRef.current;
    if (!lock) return null;
    if (Date.now() - lock.armedAt > FOLDED_CARET_LOCK_TTL_MS) {
      lockRef.current = null;
      return null;
    }
    return lock;
  }, []);

  const canApply = useCallback((lock: { text: string }) => {
    if (lock.text.length === 0 || cbRef.current.getText() !== lock.text) return false;
    if (typeof document === "undefined" || !isComposerEditorElement(document.activeElement)) return false;
    const sel = document.getSelection?.();
    if (sel && !sel.isCollapsed) return false;
    return true;
  }, []);

  const armFromPointer = useCallback(
    (target: EventTarget | null) => {
      if (!cbRef.current.isRestingCapsule() || !(target instanceof Element) || !isComposerEditorElement(target)) {
        disarm();
        return;
      }
      const text = cbRef.current.getText();
      if (text.length === 0) {
        disarm();
        return;
      }
      lockRef.current = { text, viaPointer: true, armedAt: Date.now() };
    },
    [disarm],
  );

  const cancelPointer = useCallback(() => {
    if (lockRef.current?.viaPointer) disarm();
  }, [disarm]);

  const onExpand = useCallback(() => {
    if (typeof document === "undefined" || !isComposerEditorElement(document.activeElement)) return;
    const text = cbRef.current.getText();
    if (text.length === 0) {
      disarm();
      return;
    }
    const existing = readActiveLock();
    const lock = existing && existing.text === text ? existing : { text, viaPointer: false, armedAt: Date.now() };
    lockRef.current = lock;
    if (canApply(lock)) cbRef.current.focusEnd();
    clearRaf();
    if (typeof requestAnimationFrame === "function") {
      rafRef.current = requestAnimationFrame(() => {
        rafRef.current = null;
        const cur = readActiveLock();
        if (!cur) return;
        if (canApply(cur)) cbRef.current.focusEnd();
        if (!cur.viaPointer) lockRef.current = null;
      });
    } else if (!lock.viaPointer) {
      lockRef.current = null;
    }
  }, [canApply, clearRaf, disarm, readActiveLock]);

  const consumeClick = useCallback(
    (target: EventTarget | null) => {
      const lock = readActiveLock();
      if (!lock || !lock.viaPointer) return false;
      disarm();
      if (!(target instanceof Element) || !isComposerEditorElement(target)) return false;
      if (!canApply(lock)) return false;
      cbRef.current.focusEnd();
      return true;
    },
    [canApply, disarm, readActiveLock],
  );

  return useMemo(
    () => ({ armFromPointer, cancelPointer, onExpand, consumeClick, disarm }),
    [armFromPointer, cancelPointer, consumeClick, disarm, onExpand],
  );
}

export function useCompactComposer(enabled: boolean, options?: UseCompactComposerOptions) {
  const alwaysCompact = Boolean(options?.alwaysCompact);
  const expandOnFocus = options?.expandOnFocus !== false;
  const forceExpanded = Boolean(options?.forceExpanded);
  const resetKey = options?.resetKey;
  const onExpandRef = useRef(options?.onExpand);
  onExpandRef.current = options?.onExpand;
  const box = useRef<HTMLDivElement>(null);
  const [compact, setCompact] = useState(() => Boolean(enabled && alwaysCompact));
  const [expanded, setExpanded] = useState(false);
  const wantsExpansion = useRef(false);
  const before = useRef<ReturnType<typeof measureShape> | null>(null);
  const foldedRow = useRef<ReturnType<typeof measureShape> | null>(null);
  const prevResetKey = useRef(resetKey);
  const motion = useRef<Motion | null>(null);

  useLayoutEffect(() => {
    if (prevResetKey.current === resetKey) return;
    prevResetKey.current = resetKey;
    motion.current?.stop({ aborted: true });
    foldedRow.current = null;
    wantsExpansion.current = false;
    before.current = null;
    setExpanded(false);
  }, [resetKey]);

  useLayoutEffect(() => {
    const composer = box.current;
    if (!enabled || !composer) {
      setCompact(false);
      return;
    }
    if (alwaysCompact) {
      setCompact(true);
      return;
    }
    // Create lives outside Stage. Its preview must follow the same short-pane threshold as the thread.
    const pane = composer.closest<HTMLElement>(".pane-body, .mob-create-stage");
    const app = composer.closest<HTMLElement>(".app");
    const measure = () => {
      const width = composer.clientWidth;
      if (width <= 0) return;
      const paneHeight = pane?.clientHeight ?? 0;
      // Apply a 28px hysteresis deadband around the 480w / 420h thresholds so pane edges never oscillate.
      setCompact((prev) => {
        if (prev) {
          const stillNarrow = width < 508;
          const stillShort = paneHeight > 0 && paneHeight < 448;
          return stillNarrow || stillShort;
        }
        const short = paneHeight > 0 && paneHeight <= 420;
        return width <= 480 || short;
      });
    };
    let pendingResize = false;
    const flushDeferred = () => {
      if (!pendingResize || isShellResizing() || isKeyboardAnimating()) return;
      pendingResize = false;
      measure();
    };
    const onResize = () => {
      if (isShellResizing() || isKeyboardAnimating()) {
        pendingResize = true;
        return;
      }
      measure();
    };
    // Mobile Create measures the reply capsule in a microtask for its handoff.
    // Elsewhere the observer's initial delivery avoids forcing layout during send.
    if (app?.dataset.tier === "mobile") measure();
    const observer = new ResizeObserver(onResize);
    observer.observe(composer);
    if (pane) observer.observe(pane);
    const stopShellResize = subscribeShellResizing(flushDeferred);
    const stopKeyboardAnim = subscribeKeyboardAnimating(flushDeferred);
    const attrObserver = new MutationObserver(measure);
    attrObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-tier", "data-pointer"],
    });
    if (app) {
      attrObserver.observe(app, { attributes: true, attributeFilter: ["data-tier"] });
    }
    return () => {
      observer.disconnect();
      stopShellResize();
      stopKeyboardAnim();
      attrObserver.disconnect();
    };
  }, [alwaysCompact, enabled]);

  useLayoutEffect(() => {
    const composer = box.current;
    if (!compact || !composer) return;
    let inEffect = true;
    let deferredCollapse = false;
    let kbBlurTimer: ReturnType<typeof setTimeout> | null = null;
    const clearBlurTimer = () => {
      if (kbBlurTimer !== null) {
        clearTimeout(kbBlurTimer);
        kbBlurTimer = null;
      }
    };
    const animate = (value: boolean, sync = false) => {
      if (value === wantsExpansion.current) return;
      wantsExpansion.current = value;
      // The resting Add button occupies the leading slot of the scrollable strip.
      if (!value) {
        const strip = composer.querySelector<HTMLElement>('.cbar[data-mobile="true"] > .l');
        if (strip?.scrollLeft) strip.scrollLeft = 0;
      }
      // The rim and controls move in dock-local coordinates, independent of
      // the parent lift. Both directions can run alongside the keyboard.
      if (!prefersReducedMotion()) {
        before.current = measureShape(composer);
      } else {
        before.current = null;
      }
      if (sync && !inEffect) {
        flushSync(() => setExpanded(value));
      } else {
        setExpanded(value);
      }
      if (value && !inEffect) {
        onExpandRef.current?.();
      }
    };
    const reconcile = (sync = false) => {
      clearBlurTimer();
      const next = forceExpanded || wantsEditor(composer, expandOnFocus);
      // Blur often precedes the first keyboard callback. Join the dismissal
      // once confirmed, without collapsing on a switch to another input/menu.
      if (!next && wantsExpansion.current) {
        const kb = getKeyboardState();
        if (isDismissing(kb)) {
          deferredCollapse = false;
          animate(false, sync);
          return;
        }
        if (isKeyboardAnimating()) {
          deferredCollapse = true;
          return;
        }
        if (kb.open || kb.phase === "closing") {
          deferredCollapse = true;
          kbBlurTimer = setTimeout(() => {
            kbBlurTimer = null;
            if (!deferredCollapse || isKeyboardAnimating()) return;
            deferredCollapse = false;
            animate(forceExpanded || wantsEditor(composer, expandOnFocus));
          }, KB_BLUR_DEFER_MS);
          return;
        }
      }
      deferredCollapse = false;
      animate(next, sync);
    };
    const stopKeyboardAnim = subscribeKeyboardAnimating((animating) => {
      if (animating) {
        // Let any already-committed child GPU FLIP (`.composer-surface` & controls inside `.dock`)
        // finish smoothly in `.dock`'s local coordinate space instead of snapping mid-bloom when
        // the OS keyboard starts rising 20–50ms after `focusin`.
        return;
      }
      if (deferredCollapse) {
        clearBlurTimer();
        deferredCollapse = false;
        reconcile();
      }
    });
    // Android Back can dismiss the IME without blurring its contenteditable.
    // Only release the field that actually opened a keyboard. A smaller
    // suggestion bar or a focus handoff must leave the new selection alone.
    let keyboardEditor: HTMLElement | null = null;
    let keyboardWidth = 0;
    const stopKeyboardState = subscribeKeyboard((kb) => {
      if (kb.open && (kb.phase === "opening" || kb.phase === "open")) {
        const field = document.activeElement;
        keyboardWidth = kb.stableWidth;
        keyboardEditor =
          field instanceof HTMLElement && composer.contains(field) && field.matches(".composer-editor, textarea")
            ? field
            : null;
      } else if (keyboardEditor && (kb.phase === "closed" || (kb.phase === "closing" && kb.targetHeight === 0))) {
        const field = keyboardEditor;
        keyboardEditor = null;
        // Safari can report the new layout width before updating its visual
        // viewport on rotation. That zero-inset frame is not a dismissal.
        if (
          kb.stableWidth === keyboardWidth &&
          field === document.activeElement &&
          !composer.querySelector(openOverlay)
        ) {
          field.blur();
          reconcile(true);
          return;
        }
      }
      if (!deferredCollapse) return;
      if (isDismissing(kb)) reconcile(true);
      else if (kb.phase === "closed" && !isKeyboardAnimating()) reconcile();
    });
    let frame = 0;
    const onLeave = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => reconcile(false));
    };
    const onFocusIn = () => reconcile(false);
    reconcile(false);
    inEffect = false;
    const observer = new MutationObserver(onLeave);
    observer.observe(composer, { subtree: true, attributes: true, attributeFilter: ["aria-expanded"] });
    composer.addEventListener("focusin", onFocusIn);
    composer.addEventListener("focusout", onLeave);
    return () => {
      cancelAnimationFrame(frame);
      clearBlurTimer();
      stopKeyboardAnim();
      stopKeyboardState();
      observer.disconnect();
      composer.removeEventListener("focusin", onFocusIn);
      composer.removeEventListener("focusout", onLeave);
      before.current = null;
      foldedRow.current = null;
      motion.current?.stop({ aborted: true });
    };
  }, [compact, expandOnFocus, forceExpanded]);

  useLayoutEffect(() => {
    const from = before.current;
    const composer = box.current;
    before.current = null;
    const previousRest = motion.current?.rest;
    motion.current?.stop({ aborted: true });
    if (!from || !composer || !compact || prefersReducedMotion()) return;
    const surface = composer.querySelector<HTMLElement>(".composer-surface");
    if (!surface || typeof surface.animate !== "function") return;
    const kb = getKeyboardState();
    // A phone Talk capsule does not change width on focus. Retain its empty
    // row geometry so the IME close needn't lay out a folded editor and then
    // immediately lay out the expanded toolbar again for the animation.
    const phoneRow =
      composer.closest("[data-phone-talk]") &&
      !composer.matches("[data-has-draft], [data-has-materials], [data-has-blocked], [data-voice-phase], .is-tall");
    if (expanded && !previousRest) {
      foldedRow.current = phoneRow ? from : null;
    }
    const saved = !expanded && !previousRest && phoneRow && kb.dismissalStart !== undefined ? foldedRow.current : null;
    // The same bottom edge can differ by a few floating-point units on a
    // fractional-DPR WebView. A strict comparison forces two extra layouts.
    const reuseFold =
      !!saved &&
      Math.abs(saved.width - from.width) < 0.01 &&
      Math.abs(saved.centerX - from.centerX) < 0.01 &&
      Math.abs(saved.bottom - from.bottom) < 0.01 &&
      saved.height > 0 &&
      from.height > saved.height &&
      [...saved.controls.keys()].every((node) => from.controls.has(node));
    if (reuseFold) composer.dataset.morphing = "true";
    const to = reuseFold ? saved : measureShape(composer);
    if (!to.height || !from.height || Math.abs(from.height - to.height) < 1) {
      if (reuseFold) delete composer.dataset.morphing;
      return;
    }

    const style = getComputedStyle(composer);
    const withKeyboard = expanded ? kb.phase === "opening" : isDismissing(kb);
    const keyboardDuration = withKeyboard ? kb.viewportDurationMs || (kb.targetHeight !== null ? kb.durationMs : 0) : 0;
    const duration =
      keyboardDuration || milliseconds(style.getPropertyValue(expanded ? "--motion-sheet" : "--motion-sheet-exit"));
    if (!(duration > 0)) {
      if (reuseFold) delete composer.dataset.morphing;
      return;
    }
    const easing = withKeyboard ? kb.easing : style.getPropertyValue("--ease-standard").trim() || kb.easing;
    // offsetHeight rounds multiline drafts to whole pixels and shifts the rim on reversal.
    const zoom = Number(style.getPropertyValue("--css-zoom")) || 1;
    const distance = Math.abs(from.height - to.height);

    // Reserve empty space immediately so the keyboard sees only the gap
    // left beneath a short thread. Keep the rest of the change out of flow
    // on `.dock` (when present) so siblings above `.composer` inside `.dock-in`
    // (`.queue-strip`, `.qdock`, `.goal-dock`, `.outbox-bar`, `.companion-composer-notices`)
    // never get overlapped or teleported, while `.scroll`'s scrollTop stays unclamped
    // until the rim arrives.
    const rest = expanded ? (previousRest ?? from) : to;
    const dock = composer.closest<HTMLElement>(".dock");
    const shiftTarget = dock ?? composer;
    const dockAbove = dock ? findDockAboveSiblings(composer) : [];
    const { scroller, scrollInner, floatingPills } = findDockThread(
      composer.closest<HTMLElement>(".conv, .companion-talk-stage, .mob-create-stage"),
    );
    const pinned = Boolean(
      scroller &&
        (scroller.dataset.pin === "latest" ||
          (!scroller.dataset.pin && scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop <= 2)),
    );
    const scrollTopBefore = scroller?.scrollTop ?? 0;
    const margin = shiftTarget.style.marginTop;
    const baseMarginTop = Number.parseFloat(getComputedStyle(shiftTarget).marginTop) || 0;
    const fullHeight = expanded ? to.layoutHeight : from.layoutHeight;
    const growth = (fullHeight - rest.height) / zoom;
    const gap =
      pinned && scrollInner && scroller
        ? Math.max(
            0,
            scroller.clientHeight + (expanded || reuseFold ? growth : 0) - threadContentHeight(scroller, scrollInner),
          )
        : 0;
    const shift = Math.max(0, growth - gap);
    const layoutPreShift = Math.max(0, growth - shift);
    composer.dataset.morphing = "true";
    composer.style.setProperty("--composer-morph-height", `${fullHeight / zoom}px`);
    shiftTarget.style.marginTop = `${baseMarginTop - shift}px`;
    const scrollTopAfter = scroller?.scrollTop ?? 0;
    const layout = expanded ? to : reuseFold ? from : measureShape(composer);

    // Sample the same path in both directions. On reversal only its remaining
    // segment plays, even if the toolbar hasn't appeared yet.
    const travel = Math.max(distance, layout.height - rest.height);
    const travelCss = travel / zoom;
    const remaining = distance / travel;
    const timing = { duration: duration * Math.sqrt(remaining), easing, fill: "both" } as const;
    const start = expanded ? 1 - remaining : remaining;
    const end = expanded ? 1 : 0;
    const along = <T extends Keyframe>(stops: number[], frame: (open: number) => T) => {
      const between = stops.filter((p) => p > Math.min(start, end) && p < Math.max(start, end));
      return [start, ...between.sort((a, b) => (expanded ? a - b : b - a)), end].map((p) => ({
        ...frame(p),
        offset: (p - start) / (end - start),
      }));
    };

    const toolbar = [...composer.querySelectorAll<HTMLElement>(toolbarControls)]
      .filter((el) => !layout.controls.has(el) && el.getClientRects().length)
      .map((el) => [el, Number(getComputedStyle(el).opacity)] as const);

    // Static slices keep the outline on the compositor. Animating a crop
    // alongside a transform can leave the two halves a frame apart on Android.
    const upper = surface.cloneNode(false) as HTMLElement;
    upper.classList.add("composer-surface-top");
    const middle = surface.cloneNode(false) as HTMLElement;
    // Prevent middle slice from triple-stacking outer drop shadow across upper/bottom during motion.
    middle.style.boxShadow = "none";
    surface.after(upper, middle);
    const translate = (x: number, y: number) => `translate3d(${x}px, ${y}px, 0)`;
    const height = layout.height / zoom;
    const radius = Math.min(
      height / 2,
      Number.parseFloat(style.getPropertyValue("--radius-composer")) || rest.height / (2 * zoom),
    );
    const tangent = (2 * radius * zoom - rest.height) / travel;
    const originalClip = surface.style.clipPath;
    surface.style.clipPath = `inset(calc(100% - ${radius}px) -100% -100%)`;
    upper.style.clipPath = `inset(-100% -100% calc(100% - ${radius}px))`;
    middle.style.clipPath = `inset(${radius}px -100%)`;
    middle.style.transformOrigin = `center calc(100% - ${radius}px)`;
    const restWidth = rest.width;
    const layoutWidth = layout.width;
    const hasWidthMorph = layoutWidth > 0 && restWidth > 0 && Math.abs(layoutWidth - restWidth) >= 1;
    const rims = (part: "top" | "middle" | "bottom") =>
      along([tangent], (open) => {
        const visible = (rest.height + travel * open) / zoom;
        const dy = ((rest.bottom - layout.bottom) * (1 - open)) / zoom;
        const dx = hasWidthMorph ? ((rest.centerX - layout.centerX) * (1 - open)) / zoom : 0;
        const sx = hasWidthMorph ? (restWidth + (layoutWidth - restWidth) * open) / layoutWidth : 1;
        // Only compress the corners when the capsule is shorter than their diameter.
        const scale =
          part === "middle"
            ? Math.max(0, visible - 2 * radius) / (height - 2 * radius)
            : Math.min(1, visible / (2 * radius));
        const rimShift = part === "top" ? height * scale - visible : 0;
        const scalePart =
          hasWidthMorph && scale < 1
            ? ` scale(${sx.toFixed(4)}, ${scale.toFixed(4)})`
            : hasWidthMorph
              ? ` scaleX(${sx.toFixed(4)})`
              : scale < 1
                ? ` scaleY(${scale})`
                : "";
        return { transform: translate(dx, dy + rimShift) + scalePart };
      });
    const surfaceAnim = upper.animate(rims("top"), timing);
    const nextAnims: Animation[] = [surfaceAnim, surface.animate(rims("bottom"), timing)];
    if (height > 2 * radius) nextAnims.push(middle.animate(rims("middle"), timing));
    const active: Motion = { stop: (opts) => finish(opts), rest };
    for (const [el, base] of layout.controls) {
      const old = from.controls.get(el);
      const next = to.controls.get(el);
      if (!old || !next) continue;
      const closed = rest.controls.get(el);
      if (!base.firstLineBottom || !closed || closed.y <= base.y) {
        const frame = (pos: typeof base) => ({
          transform: translate((pos.x - base.x) / zoom, (pos.y - base.y) / zoom),
        });
        nextAnims.push(el.animate([frame(old), frame(next)], timing));
        continue;
      }

      // Lift the first line clear of Add and the mic before widening the text.
      // Keep subsequent lines above the toolbar as the editor slides past it.
      const rise = closed.y - base.y;
      const extra = Math.max(0, base.height - base.firstLineBottom);
      const clear = Math.min(0.5, base.firstLineBottom / rise);
      const frames = along([clear / 2, clear, 1 - extra / rise, (1 + clear) / 2], (open) => {
        const tucked = Math.min(1, (1 - open) / (1 - clear));
        const x = open === start ? old.x - base.x : (closed.x - base.x) * (1 - open * open);
        const y = rise * (1 - open);
        const right = Math.max(0, base.width - closed.width) * tucked;
        const bottom = Math.min(extra, y);
        return {
          transform: translate(x / zoom, y / zoom),
          clipPath: `inset(0 ${right / zoom}px ${bottom / zoom}px 0)`,
          maskPosition: `calc(${tucked * 100}% - ${right / zoom}px) 0, 0 calc(${tucked * 70}% - ${bottom / zoom}px)`,
        };
      });
      // Keep the caret and placeholder moving with the buttons even when
      // a multiline draft's feathered mask needs a main-thread paint.
      nextAnims.push(
        el.animate(
          frames.map(({ transform, offset }) => ({ transform, offset })),
          timing,
        ),
      );
      const field = el.querySelector<HTMLElement>(".composer-editor") ?? el;
      nextAnims.push(
        field.animate(
          frames.map(({ clipPath, offset }) => ({ clipPath, offset })),
          timing,
        ),
      );
      if (composer.dataset.hasDraft) {
        nextAnims.push(
          el.animate(
            frames.map(({ maskPosition, offset }) => ({ maskPosition, offset })),
            timing,
          ),
        );
      }
    }
    const revealStart = 0.36;
    for (const [el, opacity] of toolbar) {
      const frames = along([revealStart], (open) => {
        const reveal = Math.max(0, (open - revealStart) / (1 - revealStart));
        return {
          opacity: opacity * reveal,
          transform: `${translate(0, 4 * (1 - reveal))} scale(${(0.96 + 0.04 * reveal).toFixed(3)})`,
        };
      });
      nextAnims.push(el.animate(frames, timing));
    }

    // 1. Glide every sibling above `.composer` inside `.dock-in` (`.queue-strip`, `.qdock`, `.goal-dock`,
    //    `.outbox-bar`, `.auto-resume-bar`, `.companion-composer-notices`) in 1:1 physical lockstep with the rim.
    if (dockAbove.length > 0 && travelCss >= 1) {
      const aboveFrames = along([tangent], (open) => ({
        translate: `0 ${(travelCss * (1 - open)).toFixed(2)}px`,
      }));
      for (const sibling of dockAbove) {
        nextAnims.push(sibling.animate(aboveFrames, timing));
      }
    }

    // 2. Glide `.scrollInner` in exact physical contact lockstep with the rim.
    //    On collapse, measure the exact scrollTop drop caused by browser clamping so partial/short threads
    //    and detached readers near bottom NEVER jump upward on frame 0.
    //    Uses individual `translate` so it composes cleanly with `keyboard-motion.ts`'s `transform`.
    const followRim = (el: HTMLElement, clearance: number) => {
      if (clearance >= travelCss) return;
      const frames = along([(clearance * zoom) / travel], (open) => ({
        translate: `0 ${Math.min(0, clearance - travelCss * open)}px`,
      }));
      nextAnims.push(el.animate(frames, timing));
    };
    if (scrollInner && scroller) {
      if (expanded) {
        if (pinned) followRim(scrollInner, gap);
      } else {
        const clampedDrop = Math.max(0, scrollTopBefore - scrollTopAfter);
        if (clampedDrop > 0.5) {
          followRim(scrollInner, Math.max(0, travelCss - clampedDrop));
        } else if (pinned) {
          const syntheticDrop = Math.min(scrollTopBefore, Math.max(0, growth - gap));
          if (syntheticDrop > 0.5) {
            followRim(scrollInner, Math.max(0, travelCss - syntheticDrop));
          } else if (scrollTopBefore === 0 && scroller.scrollHeight > scroller.clientHeight + 1) {
            followRim(scrollInner, gap);
          }
        }
      }
    }

    // 3. Move the jump, fork and history controls in lockstep with the rim.
    if (floatingPills.length > 0 && travelCss >= 1) {
      const pillFrames = along([tangent], (open) => ({
        translate: `0 ${(layoutPreShift - travelCss * open).toFixed(2)}px`,
      }));
      for (const pill of floatingPills) {
        nextAnims.push(pill.animate(pillFrames, timing));
      }
    }

    // 4. Clip `.scroll` during standalone morphs (no active keyboard session) so unpinned messages never
    //    bleed behind the rising composer rim, handing off cleanly to `keyboard-motion.ts` if the IME joins.
    let scrollerClipAnim: Animation | null = null;
    const cancelScrollerClip = () => {
      if (!scrollerClipAnim) return;
      scrollerClipAnim.cancel();
      scrollerClipAnim = null;
    };
    if (scroller && shift > 0.5 && !isKeyboardAnimating()) {
      const clipFrames = along([tangent], (open) => {
        const clip = Math.max(0, travelCss * open - layoutPreShift);
        return { clipPath: `inset(0px 0px ${clip.toFixed(2)}px 0px)` };
      });
      scrollerClipAnim = scroller.animate(clipFrames, timing);
    }

    bumpComposerMorphCount(1);
    let morphCountReleased = false;
    const releaseMorphCount = () => {
      if (morphCountReleased) return;
      morphCountReleased = true;
      bumpComposerMorphCount(-1);
    };

    if (dock && shift > 0.5) {
      setActiveDockMorph(dock, {
        dock,
        getLiveShift: () => {
          const p = Number(surfaceAnim.effect?.getComputedTiming?.().progress);
          const frac = Number.isFinite(p) ? Math.min(1, Math.max(0, p)) : expanded ? 1 : 0;
          const open = start + (end - start) * frac;
          return Math.max(0, travelCss * open - layoutPreShift);
        },
        endShift: expanded ? shift : 0,
        handOffClip: cancelScrollerClip,
      });
    }

    let stopWaiting: (() => void) | undefined;
    const finish = (opts?: MorphFinishOptions) => {
      if (motion.current !== active) return;
      motion.current = null;
      stopWaiting?.();
      cancelScrollerClip();
      if (dock) setActiveDockMorph(dock, null);
      for (const animation of nextAnims) animation.cancel();
      upper.remove();
      middle.remove();
      surface.style.clipPath = originalClip;
      shiftTarget.style.marginTop = margin;
      composer.style.removeProperty("--composer-morph-height");
      delete composer.dataset.morphing;
      if (
        !opts?.aborted &&
        expanded &&
        shift > 0 &&
        pinned &&
        scroller &&
        scroller.dataset.pin !== "reading" &&
        composer.isConnected &&
        !opts?.skipScrollScrollers?.has(scroller)
      ) {
        // Commit the remaining height without treating it as a manual scroll.
        scroller.dataset.kbScrollWriteAt = String(Date.now());
        scroller.scrollTop = scroller.scrollHeight;
      }
      releaseMorphCount();
    };
    motion.current = active;
    if (!expanded && withKeyboard && dock?.closest("[data-phone-talk]")) {
      syncDismissal(nextAnims, kb.dismissalStart);
    }
    surfaceAnim.onfinish = () => {
      // A late IME can still be lifting or lowering the thread when the capsule finishes.
      // Register with `keyboard-motion.ts` so `finishDockSession` commits layout + clears
      // `marginTop` + writes `scrollTop` atomically in ONE frame with zero double-jump.
      if (motion.current !== active) return;
      if (shift > 0 && isKeyboardAnimating()) {
        const unregisterPending = registerPendingMorphFinish(finish);
        const stopSub = subscribeKeyboardAnimating((moving) => {
          if (!moving) finish();
        });
        stopWaiting = () => {
          unregisterPending();
          stopSub();
        };
      } else finish();
    };
    surfaceAnim.oncancel = () => finish();
  }, [compact, expanded]);

  const interruptMotion = useCallback(() => motion.current?.stop({ aborted: true }), []);
  return { box, compact, expanded, interruptMotion };
}
