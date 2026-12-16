// Unified Soft-Keyboard Controller across iOS Safari/WKWebView, Android Chrome/WebView, and iPadOS.
// - Works across ALL FormTiers (including Tablet wide / medium-dock / medium-sheet — never disabled on iPad!).
// - Anti-double-padding formula subtracts any OS layout viewport shrink from native Capacitor keyboard heights.
// - Tracks stable non-keyboard baseline height so tablets never trip SHORT_LANDSCAPE into Phone tier mid-typing.
// - Synchronizes platform-calibrated transition duration & easing + iOS visualViewport.offsetTop header lock.
import { type RefObject, useEffect, useLayoutEffect, useSyncExternalStore } from "react";
import type { KeyboardMotionController } from "./keyboard-motion.ts";

let keyboardMotionMod: typeof import("./keyboard-motion.ts") | null = null;
let keyboardMotionPromise: Promise<typeof import("./keyboard-motion.ts")> | null = null;

function preloadKeyboardMotion(): Promise<typeof import("./keyboard-motion.ts")> {
  if (keyboardMotionMod) return Promise.resolve(keyboardMotionMod);
  if (!keyboardMotionPromise) {
    keyboardMotionPromise = import("./keyboard-motion.ts").then((mod) => {
      keyboardMotionMod = mod;
      return mod;
    });
  }
  return keyboardMotionPromise;
}

export type KeyboardPhase = "closed" | "opening" | "open" | "closing";

export interface KeyboardState {
  /** Net upward inset needed in effective CSS px (zoom-aware, zero double-padding). */
  inset: number;
  /** Raw keyboard occlusion height in unzoomed viewport px (before deducting layout shrink). */
  rawHeight: number;
  /** Zoom-adjusted target inset announced by native `onStart` (Android API 30+), when known. */
  targetHeight: number | null;
  /** True when a full virtual keyboard is open (>= 100px) — hides bottom nav & switches keyboardMode. */
  open: boolean;
  /** Current transition phase. */
  phase: KeyboardPhase;
  /** Platform-matched transition duration in ms (0 when native frame-by-frame animation drives height). */
  durationMs: number;
  /** Document clock at the start of a timed native dismissal, before any listener measures layout. */
  dismissalStart?: number;
  /** CSS timing curve matching the OS keyboard curve. */
  easing: string;
  /** iOS visualViewport.offsetTop drift for locking top bars in place. */
  viewportOffsetTop: number;
  /** Height visible above the keyboard in layout CSS pixels, independent of pinch zoom. */
  viewportHeight: number;
  /** Interpolate a single large viewport resize; follow smaller keyboard frames directly. */
  viewportDurationMs: number;
  /** Width of the layout used to measure the keyboard and its moving surfaces. */
  stableWidth: number;
  /** Last known layout viewport height when the keyboard was closed (for stable FormTier evaluation). */
  stableHeight: number;
}

export interface NativeKeyboardEventDetail {
  height: number;
  targetHeight?: number;
  phase?: KeyboardPhase;
  durationMs?: number;
  easing?: string;
}

// Platform-calibrated soft-keyboard curves:
// - iOS/iPadOS UIKit critically-damped smooth deceleration (monotonically smooth x1 < x2, matching
//   `COMPACT_EASE` so composer bloom and keyboard glide share one unhurried curve with zero mid-start whip).
// - Android AOSP SYNC_IME_INTERPOLATOR: smooth launch and unhurried deceleration with zero abrupt slam.
const IOS_EASE = "cubic-bezier(0.22, 1, 0.36, 1)";
const ANDROID_EASE = "cubic-bezier(0.2, 0, 0, 1)";
const WEB_JUMP_BASE_MS = 115;
const WEB_JUMP_PER_PX = 0.28;
const WEB_JUMP_MAX_MS = 230;
const APPLE_WEB_JUMP_BASE_MS = 145;
const APPLE_WEB_JUMP_PER_PX = 0.36;
const APPLE_WEB_JUMP_MAX_MS = 285;
const ANDROID_H5_JUMP_THRESHOLD_PX = 120;
const STREAMING_STEP_WINDOW_MS = 135;
const STREAM_IDLE_SETTLE_MS = 75;
const FULL_KEYBOARD_THRESHOLD_PX = 100;
const ACCESSORY_BAR_MIN_PX = 36;
const LAYOUT_WIDTH_TOLERANCE_PX = 20;

/** The IME can report zero occlusion while the shell still has the previous,
 * shrunken height until its next resize frame. Keep the unoccluded height
 * on dismissal, but never carry it across a turn into a different width. */
export function keyboardLayoutHeight(kb: KeyboardState, width: number): number {
  return Math.abs(width - kb.stableWidth) <= LAYOUT_WIDTH_TOLERANCE_PX ? kb.stableHeight : 0;
}

function roundSubpixel(value: number): number {
  return Math.round(value * 100) / 100;
}

function isAndroidUA(): boolean {
  return typeof navigator !== "undefined" && /Android/i.test(navigator.userAgent || "");
}

function isAppleTouchUA(): boolean {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent || "";
  const maxTouch = typeof navigator.maxTouchPoints === "number" ? navigator.maxTouchPoints : 0;
  return /iPhone|iPad|iPod/i.test(ua) || (/Macintosh/i.test(ua) && maxTouch > 1);
}

function defaultDurationMs(): number {
  if (typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return 0;
  return isAndroidUA() ? 240 : 320;
}

function webJumpDurationMs(deltaPx = 280, appleTouch = isAppleTouchUA()): number {
  if (typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return 0;
  const dist = Math.max(0, Math.min(420, Math.abs(deltaPx)));
  if (appleTouch) {
    return Math.round(Math.min(APPLE_WEB_JUMP_MAX_MS, APPLE_WEB_JUMP_BASE_MS + dist * APPLE_WEB_JUMP_PER_PX));
  }
  return Math.round(Math.min(WEB_JUMP_MAX_MS, WEB_JUMP_BASE_MS + dist * WEB_JUMP_PER_PX));
}

function defaultEasing(): string {
  return isAndroidUA() ? ANDROID_EASE : IOS_EASE;
}

export function isEditableElement(el: Element | null): el is HTMLElement {
  if (!el || !(el instanceof HTMLElement)) return false;
  if (el === document.body || el === document.documentElement) return false;
  const tag = el.tagName;
  if (tag === "TEXTAREA" || tag === "SELECT") return true;
  if (tag === "INPUT") {
    const type = (el as HTMLInputElement).type;
    return !["button", "submit", "reset", "checkbox", "radio", "range", "color", "file", "hidden"].includes(type);
  }
  return el.isContentEditable || el.getAttribute("role") === "textbox";
}

function hasFocusedEditable(): boolean {
  if (typeof document === "undefined") return false;
  return isEditableElement(document.activeElement);
}

let state: KeyboardState = {
  inset: 0,
  rawHeight: 0,
  targetHeight: null,
  open: false,
  phase: "closed",
  durationMs: defaultDurationMs(),
  easing: defaultEasing(),
  viewportOffsetTop: 0,
  viewportHeight: typeof window !== "undefined" ? window.innerHeight : 900,
  viewportDurationMs: 0,
  stableWidth: typeof window !== "undefined" ? window.innerWidth : 1440,
  stableHeight: typeof window !== "undefined" ? window.innerHeight : 900,
};

let activeZoom = 1;
let nativeRaw = 0;
let nativeTargetRaw: number | null = null;
let nativeDurationOverride: number | null = null;
let nativeEasingOverride: string | null = null;
let nativePhaseOverride: KeyboardPhase | null = null;
let viewportTransitionUntil = 0;
let lastViewportResizeAt = 0;
let lastViewportDelta = 0;
let activeViewportJumpMs = 0;
let settleTimer: ReturnType<typeof setTimeout> | null = null;
let focusRefreshTimer: ReturnType<typeof setTimeout> | null = null;
let scrollLockQueued = false;
let scrollResetRaf = 0;
let attached = false;

const listeners = new Set<(next: KeyboardState) => void>();

function notifyListeners(): void {
  for (const fn of listeners) fn(state);
}

function readViewport() {
  const innerW = window.innerWidth;
  const innerH = window.innerHeight;
  const vv = window.visualViewport;
  const scale = vv?.scale || 1;
  // Safari can briefly report a negative height with its landscape tab
  // strip and keyboard accessory bar both visible.
  const visualHeight = vv ? Math.max(0, Math.min(innerH, Math.round(vv.height * scale))) : innerH;
  const vvOffsetTop = vv && Math.abs(scale - 1) < 0.01 ? Math.max(0, Math.round(vv.offsetTop)) : 0;
  return { innerW, innerH, visualHeight, vvOffsetTop };
}

let viewport: ReturnType<typeof readViewport>;

// Reading visualViewport can force a layout. The native IME bridge streams its own
// geometry; sample the browser only when its viewport or focus actually changes.
function refreshViewport() {
  if (typeof window === "undefined") return;
  viewport = readViewport();
  computeNext();
}

function computeNext(nativeStart?: number): void {
  if (typeof window === "undefined") return;
  const z = activeZoom > 0 ? activeZoom : 1;
  const { innerW, innerH, visualHeight, vvOffsetTop } = viewport;
  const visualShrink = innerH - visualHeight;
  const vvOccludedRaw = Math.max(0, visualShrink - vvOffsetTop);
  const editableFocused = hasFocusedEditable();
  // Keep the pre-focus height through small IME frames, including dismissal after blur.
  const widthChanged = Math.abs(innerW - state.stableWidth) > LAYOUT_WIDTH_TOLERANCE_PX;
  const stableWidth = widthChanged ? innerW : state.stableWidth;
  const trackingLayout =
    editableFocused || ((state.open || state.phase === "closing") && nativePhaseOverride !== "closed");
  const stableHeight =
    widthChanged || (!trackingLayout && visualShrink < ACCESSORY_BAR_MIN_PX && nativeRaw === 0)
      ? innerH
      : Math.max(innerH, state.stableHeight);
  const shrunkAfterBaseline = Math.max(0, stableHeight - innerH);

  // Deduct any layout shrink (adjustResize or resizes-content) from the
  // native keyboard height so the composer only clears the keyboard once.
  const effectiveNativeRaw = nativeRaw > 0 ? Math.max(0, nativeRaw - shrunkAfterBaseline) : 0;

  let vvNetRaw = 0;
  if (vvOccludedRaw >= FULL_KEYBOARD_THRESHOLD_PX || ((editableFocused || state.inset > 0) && !isAppleTouchUA())) {
    vvNetRaw = vvOccludedRaw;
  } else if (vvOccludedRaw >= ACCESSORY_BAR_MIN_PX && editableFocused && isAppleTouchUA()) {
    // iPadOS shortcut accessory bar above external keyboard (~44-55px)
    vvNetRaw = vvOccludedRaw;
  }

  // Native callbacks already describe the IME. A lagging visualViewport on dismissal
  // must not send the editor back to the previous keyboard height.
  const netRaw = nativePhaseOverride ? effectiveNativeRaw : Math.max(vvNetRaw, effectiveNativeRaw);
  const rawHeight = Math.max(
    nativeRaw,
    nativePhaseOverride ? 0 : visualShrink,
    trackingLayout ? shrunkAfterBaseline : 0,
  );
  const inset = netRaw > 0 ? roundSubpixel(netRaw / z) : 0;
  const effectiveTargetRaw = nativeTargetRaw !== null ? Math.max(0, nativeTargetRaw - shrunkAfterBaseline) : null;
  const targetHeight = effectiveTargetRaw !== null ? roundSubpixel(effectiveTargetRaw / z) : null;
  const targetOpensKeyboard =
    nativePhaseOverride === "opening" && nativeTargetRaw !== null && nativeTargetRaw >= FULL_KEYBOARD_THRESHOLD_PX;
  const open =
    rawHeight >= FULL_KEYBOARD_THRESHOLD_PX ||
    nativeRaw >= FULL_KEYBOARD_THRESHOLD_PX ||
    inset >= Math.round(80 / z) ||
    targetOpensKeyboard;

  const prevOpen = state.open;
  const preferredDuration = nativeDurationOverride === 0 ? 0 : defaultDurationMs();
  const durationMs = preferredDuration === 0 ? 0 : (nativeDurationOverride ?? preferredDuration);
  const easing = nativeEasingOverride ?? defaultEasing();

  const viewportHeight = Math.max(0, Math.min(visualHeight, innerH - effectiveNativeRaw));
  let phase: KeyboardPhase = nativePhaseOverride ?? state.phase;
  if (!nativePhaseOverride) {
    const growing = inset > state.inset || (rawHeight > state.rawHeight && viewportHeight < state.viewportHeight);
    const shrinking = inset < state.inset || (rawHeight < state.rawHeight && viewportHeight > state.viewportHeight);
    if (open && !prevOpen) phase = "opening";
    else if (!open && prevOpen) phase = "closing";
    else if (growing && (inset > 0 || rawHeight >= ACCESSORY_BAR_MIN_PX)) phase = "opening";
    else if (shrinking && (prevOpen || state.inset > 0 || state.rawHeight >= ACCESSORY_BAR_MIN_PX)) phase = "closing";
    // A resize and a scroll notification often describe the same frame.
    // Keep the active direction until idle, even below the visibility threshold.
    else if (state.phase !== "opening" && state.phase !== "closing") phase = open ? "open" : "closed";
  }
  // A rotation can increase the visible height AND the inset together. Neither
  // change is an IME gesture. Publish the new bounds together before paint.
  if ((widthChanged || durationMs === 0) && !nativePhaseOverride) phase = open ? "open" : "closed";
  const now = performance.now();
  const vpDelta = viewportHeight - state.viewportHeight;
  const insetDelta = inset - state.inset;
  // On iOS Safari H5, window.scrollTo(0, 0) clears visualViewport.offsetTop while visualViewport.height
  // stays constant, causing a large one-shot `inset` jump. Track whichever axis moved more so neither
  // viewport-height jumps nor Safari offsetTop-correction jumps ever teleport in 0ms.
  const effectiveDelta = Math.abs(insetDelta) > Math.abs(vpDelta) ? -insetDelta : vpDelta;
  const appleTouch = isAppleTouchUA();
  const jumpMs = webJumpDurationMs(effectiveDelta, appleTouch);
  if (widthChanged || durationMs === 0 || jumpMs === 0 || nativePhaseOverride !== null) {
    viewportTransitionUntil = 0;
    lastViewportDelta = 0;
    activeViewportJumpMs = 0;
  } else if (effectiveDelta !== 0 && (rawHeight > 0 || state.rawHeight > 0 || inset > 0 || state.inset > 0)) {
    const sameDirection = lastViewportDelta !== 0 && Math.sign(effectiveDelta) === Math.sign(lastViewportDelta);
    const rapidFollowup = lastViewportResizeAt > 0 && now - lastViewportResizeAt <= STREAMING_STEP_WINDOW_MS;
    const jumpThreshold =
      appleTouch || (prevOpen && open && state.phase === "open")
        ? ACCESSORY_BAR_MIN_PX
        : isAndroidUA()
          ? ANDROID_H5_JUMP_THRESHOLD_PX
          : FULL_KEYBOARD_THRESHOLD_PX;
    // Distinguish genuine live streaming frames (incremental steps on Android/Blink) from a 2-event
    // accessory-bar + full-keyboard jump. Apple WebKit (iOS/iPadOS Safari & Standalone PWA) NEVER
    // streams 60fps visualViewport frames: rapid consecutive events are `resize` + `scroll` /
    // shortcut-bar settlements and MUST stay smoothly WAAPI-animated instead of snapping to 0ms.
    const isAccessoryThenFullJump =
      Math.abs(effectiveDelta) >= Math.max(jumpThreshold, 140) &&
      Math.abs(lastViewportDelta) > 0 &&
      Math.abs(lastViewportDelta) <= 84 &&
      Math.abs(effectiveDelta) > Math.abs(lastViewportDelta) * 2.2;
    if (!appleTouch && rapidFollowup && sameDirection && !isAccessoryThenFullJump) {
      // Consecutive rapid frames in the same direction prove a non-Apple browser is streaming live frames:
      // drop synthetic interpolation immediately so we track 1:1 with zero trailing lag.
      viewportTransitionUntil = 0;
      activeViewportJumpMs = 0;
    } else if (Math.abs(effectiveDelta) >= jumpThreshold) {
      // Single large browser viewport jump (or iOS/iPadOS discrete/2-step resize / offsetTop snap):
      // glide with distance-calibrated critically-damped easing instead of slamming abruptly.
      viewportTransitionUntil = now + jumpMs;
      activeViewportJumpMs = jumpMs;
    } else if (now < viewportTransitionUntil && (!sameDirection || appleTouch)) {
      // Quick reversal or small Apple WebKit follow-up settlement while an in-flight jump is running:
      // retarget cleanly without aborting WAAPI mid-flight.
      viewportTransitionUntil = now + jumpMs;
      activeViewportJumpMs = jumpMs;
    }
    lastViewportResizeAt = now;
    lastViewportDelta = effectiveDelta;
  }
  const viewportDurationMs = now < viewportTransitionUntil ? activeViewportJumpMs || jumpMs : 0;

  // Consume the terminal native frame *before* releasing its override. Treating
  // it as a browser resize starts a second, synthetic close after Android stops.
  if (nativePhaseOverride === "closed" && nativeRaw === 0 && vvOccludedRaw === 0 && shrunkAfterBaseline === 0) {
    nativePhaseOverride = null;
    nativeDurationOverride = null;
    nativeEasingOverride = null;
    nativeTargetRaw = null;
  }

  if (
    state.inset === inset &&
    state.rawHeight === rawHeight &&
    state.targetHeight === targetHeight &&
    state.open === open &&
    state.phase === phase &&
    state.durationMs === durationMs &&
    state.easing === easing &&
    state.viewportOffsetTop === vvOffsetTop &&
    state.viewportHeight === viewportHeight &&
    state.viewportDurationMs === viewportDurationMs &&
    state.stableWidth === stableWidth &&
    state.stableHeight === stableHeight
  ) {
    return;
  }

  state = {
    inset,
    rawHeight,
    targetHeight,
    open,
    phase,
    durationMs,
    ...(nativeStart !== undefined && phase === "closing" && targetHeight === 0 && durationMs > 0
      ? { dismissalStart: nativeStart }
      : {}),
    easing,
    viewportOffsetTop: vvOffsetTop,
    viewportHeight,
    viewportDurationMs,
    stableWidth,
    stableHeight,
  };
  notifyListeners();

  // Settle opening -> open / closing -> closed after transition completes.
  // Streaming H5 visualViewport frames have `viewportDurationMs === 0`, so use an idle debounce timer
  // to guarantee atomic handoff after the final browser frame instead of staying stuck in opening/closing.
  if (settleTimer !== null) {
    clearTimeout(settleTimer);
    settleTimer = null;
  }
  const settleDelay = nativePhaseOverride
    ? durationMs > 0
      ? durationMs + 30
      : 0
    : viewportDurationMs > 0
      ? viewportDurationMs + 30
      : STREAM_IDLE_SETTLE_MS;
  if ((phase === "opening" || phase === "closing") && settleDelay > 0) {
    settleTimer = setTimeout(() => {
      settleTimer = null;
      nativePhaseOverride = null;
      nativeTargetRaw = null;
      const settled: KeyboardPhase = state.open ? "open" : "closed";
      if (state.phase !== settled || state.targetHeight !== null || state.viewportDurationMs !== 0) {
        const { dismissalStart: _, ...rest } = state;
        state = { ...rest, phase: settled, targetHeight: null, viewportDurationMs: 0 };
        notifyListeners();
      }
    }, settleDelay);
  }

  // Touch WebView / fallback top-bar lock: prevent browsers from scrolling the fixed document off-screen.
  // Flush in a microtask before the next vsync paint so topbars and fixed overlays never paint a 1-frame offset flash,
  // then re-sample visualViewport on the next animation frame if the browser doesn't emit a follow-up scroll event.
  if ((isAppleTouchUA() || isAndroidUA()) && (open || editableFocused) && window.scrollY > 0 && !scrollLockQueued) {
    scrollLockQueued = true;
    queueMicrotask(() => {
      scrollLockQueued = false;
      if (
        (state.open || hasFocusedEditable()) &&
        window.scrollY !== 0 &&
        !document.querySelector(".app[data-keyboard-viewport]")
      ) {
        try {
          window.scrollTo(0, 0);
        } catch {
          // Ignore scroll errors in non-scrolling environments
        }
        if (typeof requestAnimationFrame === "function" && !scrollResetRaf) {
          scrollResetRaf = requestAnimationFrame(() => {
            scrollResetRaf = 0;
            if (nativeRaw === 0 && nativePhaseOverride === null) refreshViewport();
          });
        }
      }
    });
  }
}

function attach(): void {
  if (attached || typeof window === "undefined") return;
  attached = true;
  const vv = window.visualViewport;
  const onNative = (ev: Event) => {
    const detail = (ev as CustomEvent<NativeKeyboardEventDetail | { height?: number }>).detail;
    const h = detail?.height;
    nativeRaw = typeof h === "number" && Number.isFinite(h) && h > 0 ? roundSubpixel(h) : 0;
    const d = detail as NativeKeyboardEventDetail | undefined;
    nativeTargetRaw =
      typeof d?.targetHeight === "number" && Number.isFinite(d.targetHeight) && d.targetHeight >= 0
        ? roundSubpixel(d.targetHeight)
        : null;
    nativeDurationOverride = typeof d?.durationMs === "number" && Number.isFinite(d.durationMs) ? d.durationMs : null;
    nativeEasingOverride = typeof d?.easing === "string" && d.easing ? d.easing : null;
    nativePhaseOverride = d?.phase ?? null;
    computeNext(performance.now());
  };
  const onFocusChange = () => {
    // Native IME bridges already stream authoritative geometry; skip forcing a visualViewport layout read mid-animation.
    if (nativeRaw > 0 || nativePhaseOverride !== null) return;
    if (focusRefreshTimer !== null) clearTimeout(focusRefreshTimer);
    // Re-evaluate promptly after focus/blur to catch layout-resize keyboards and clear stale offsetTop.
    focusRefreshTimer = setTimeout(() => {
      focusRefreshTimer = null;
      if (nativeRaw > 0 || nativePhaseOverride !== null) return;
      refreshViewport();
    }, 16);
  };
  vv?.addEventListener("resize", refreshViewport, { passive: true });
  vv?.addEventListener("scroll", refreshViewport, { passive: true });
  window.addEventListener("resize", refreshViewport, { passive: true });
  window.addEventListener("ramulus:keyboard-inset", onNative);
  document.addEventListener("focusin", onFocusChange, true);
  document.addEventListener("focusout", onFocusChange, true);
  refreshViewport();
}

/** Dispatches a native Capacitor keyboard height/animation update into the unified KeyboardController. */
export function dispatchNativeKeyboardEvent(detail: NativeKeyboardEventDetail): void {
  if (typeof window === "undefined") return;
  attach();
  const safe = Number.isFinite(detail.height) && detail.height > 0 ? roundSubpixel(detail.height) : 0;
  window.dispatchEvent(
    new CustomEvent<NativeKeyboardEventDetail>("ramulus:keyboard-inset", {
      detail: { ...detail, height: safe },
    }),
  );
}

export function getKeyboardState(): KeyboardState {
  attach();
  return state;
}

/** Recheck line wrapping after the shell has committed the new dock widths.
 * A narrow split may be several lines taller than on the viewport event. */
export function revealRotatedDraft(zoom: number): void {
  if (state.open && document.activeElement?.closest(".newwrap > .dock")) {
    keyboardMotionMod?.ensureFocusedEditableVisible(state, zoom);
  }
}

export function subscribeKeyboard(listener: (next: KeyboardState) => void): () => void {
  attach();
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const ZERO_STATE: KeyboardState = {
  inset: 0,
  rawHeight: 0,
  targetHeight: null,
  open: false,
  phase: "closed",
  durationMs: 320,
  easing: IOS_EASE,
  viewportOffsetTop: 0,
  viewportHeight: 900,
  viewportDurationMs: 0,
  stableWidth: 1440,
  stableHeight: 900,
};

/**
 * Subscribes to live soft-keyboard occlusion & animation state (zoom-aware).
 * Always pass `active = env.keyboardAware` (true on Phone, Tablet, Capacitor & coarse-pointer devices).
 */
export function useKeyboardValue<T>(active: boolean, zoom: number, select: (kb: KeyboardState) => T): T {
  useEffect(() => {
    if (!active) return;
    activeZoom = zoom > 0 ? zoom : 1;
    attach();
    computeNext();
  }, [active, zoom]);

  return useSyncExternalStore(
    active ? subscribeKeyboard : subscribeInactive,
    () => select(active ? state : ZERO_STATE),
    () => select(ZERO_STATE),
  );
}

const subscribeInactive = () => () => {};
export const keyboardVisible = (kb: KeyboardState) =>
  kb.open || kb.inset > 0 || (kb.phase === "opening" && (kb.targetHeight ?? 0) > 0);

/** Apply continuous geometry directly. React consumers subscribe only to their discrete UI state. */
export function useKeyboardStyles(
  active: boolean,
  zoom: number,
  fitViewport = false,
  target?: RefObject<HTMLElement | null>,
  appTarget?: RefObject<HTMLElement | null>,
) {
  useLayoutEffect(() => {
    if (!active) return;
    const el = target ? target.current : document.documentElement;
    if (!el) return;
    activeZoom = zoom > 0 ? zoom : 1;
    attach();
    computeNext();
    const { style } = el;
    let previous: KeyboardState | undefined;
    let previousViewportLoss = -1;
    let previousVisible: boolean | undefined;
    let previousOffset: number | undefined;

    const commitLayout = (kb: KeyboardState, opts?: { stateOnly?: boolean }) => {
      const appEl = appTarget?.current ?? null;
      const visible = keyboardVisible(kb);
      if (previousOffset !== kb.viewportOffsetTop) {
        previousOffset = kb.viewportOffsetTop;
        style.setProperty("--vv-offset-top", `${kb.viewportOffsetTop}px`);
      }
      if (el.dataset.kbState !== kb.phase) el.dataset.kbState = kb.phase;
      if (previousVisible !== visible) {
        previousVisible = visible;
        if (visible) {
          el.dataset.kbOpen = "true";
          if (appEl) {
            appEl.dataset.kbOpen = "true";
            appEl.dataset.mobileKeyboard = "on";
          }
        } else {
          delete el.dataset.kbOpen;
          if (appEl) {
            delete appEl.dataset.kbOpen;
            delete appEl.dataset.mobileKeyboard;
          }
        }
      }
      // Size phone chrome against the unoccluded viewport. In short landscape,
      // reserve the last row for typing if the 44px header and 60px dock
      // cannot both fit. Start fading before the dock finishes its lift.
      if (appEl) {
        const short = kb.stableHeight <= 500;
        const band = visible && kb.viewportHeight / zoom < 104 ? "single-row" : "regular";
        if (short && el.dataset.shortViewport !== band) el.dataset.shortViewport = band;
        if (!short && el.hasAttribute("data-short-viewport")) delete el.dataset.shortViewport;
      }
      // A metadata-only write must not consume the pending geometry or easing.
      if (opts?.stateOnly) return;
      if (appEl && (previous?.stableWidth !== kb.stableWidth || previous.stableHeight !== kb.stableHeight)) {
        appEl.toggleAttribute("data-portrait", kb.stableWidth < kb.stableHeight);
      }
      // A fitted browser can lose height to its own toolbar while the editor
      // stays focused. Only release space when the navigation actually hides.
      const viewportLoss = fitViewport
        ? visible
          ? Math.max(0, Math.round((kb.stableHeight - kb.viewportHeight) / zoom))
          : 0
        : Math.max(0, Math.round(kb.rawHeight / zoom) - kb.inset);
      if (viewportLoss !== previousViewportLoss) {
        style.setProperty("--kb-viewport-loss", `${viewportLoss}px`);
        previousViewportLoss = viewportLoss;
      }
      if (previous?.inset !== kb.inset || !style.getPropertyValue("--kb-inset")) {
        style.setProperty("--kb-inset", `${kb.inset}px`);
      }
      // Settling a discrete jump changes the phase but moves no pixels. Avoid
      // invalidating every descendant by resetting inherited timing at idle.
      if (previous?.inset !== kb.inset || previous?.viewportHeight !== kb.viewportHeight) {
        const isNative = nativeRaw > 0 || nativePhaseOverride !== null;
        const timing = `${isNative ? kb.durationMs : kb.viewportDurationMs}ms`;
        if (style.getPropertyValue("--kb-duration") !== timing) style.setProperty("--kb-duration", timing);
      }
      if (previous?.easing !== kb.easing) style.setProperty("--kb-ease", kb.easing);
      if (
        fitViewport &&
        (previous?.viewportHeight !== kb.viewportHeight || !style.getPropertyValue("--keyboard-viewport-height"))
      ) {
        style.setProperty("--keyboard-viewport-height", `${kb.viewportHeight / zoom}px`);
      }
      previous = kb;
    };

    let disposed = false;
    let motion: KeyboardMotionController | null = keyboardMotionMod
      ? keyboardMotionMod.createKeyboardMotionController({
          getAppEl: () => appTarget?.current ?? document.querySelector<HTMLElement>(".app"),
          commitLayout,
        })
      : null;

    const apply = (kb: KeyboardState) => {
      const isStreaming =
        (nativePhaseOverride !== null && kb.durationMs === 0 && (kb.phase === "opening" || kb.phase === "closing")) ||
        (!nativePhaseOverride && kb.viewportDurationMs === 0 && (kb.phase === "opening" || kb.phase === "closing"));
      if (motion) {
        motion.apply(kb, zoom, fitViewport, isStreaming);
        return;
      }
      commitLayout(kb);
    };

    // Preload the keyboard motion choreographer as soon as a mobile/touch shell mounts
    // (keeping it code-split out of desktop startup while guaranteeing zero cold-start
    // latency on the user's very first input tap).
    if (!motion) {
      void preloadKeyboardMotion().then((mod) => {
        if (disposed || motion) return;
        motion = mod.createKeyboardMotionController({
          getAppEl: () => appTarget?.current ?? document.querySelector<HTMLElement>(".app"),
          commitLayout,
        });
        // Prime `hasCommitted` and resting layout metrics immediately (even while keyboard is closed)
        // so the user's VERY FIRST keyboard open animates smoothly instead of cold-snapping in 0ms!
        apply(getKeyboardState());
      });
    }

    apply(getKeyboardState());
    const unsubscribe = subscribeKeyboard(apply);
    // A centered draft can grow below the caret as it wraps or gains
    // attachments. Keep its send row in view without scrolling the document.
    let draftObserver: ResizeObserver | undefined;
    const stopDraftObserver = () => {
      draftObserver?.disconnect();
      draftObserver = undefined;
    };
    const observeDraft = (target: Element | null) => {
      stopDraftObserver();
      const dock = target?.closest(".newwrap > .dock");
      if (!dock || typeof ResizeObserver === "undefined") return;
      draftObserver = new ResizeObserver(() => {
        if (state.phase === "open" && dock.contains(document.activeElement)) motion?.revealFocused(state, zoom);
      });
      draftObserver.observe(dock);
    };
    observeDraft(document.activeElement);
    let revealRaf = 0;
    const onFocusInReveal = (ev: FocusEvent) => {
      if (!isEditableElement(ev.target as Element | null)) return;
      observeDraft(ev.target as Element);
      if (!state.open || state.phase !== "open") return;
      if (typeof requestAnimationFrame !== "function") return;
      cancelAnimationFrame(revealRaf);
      revealRaf = requestAnimationFrame(() => {
        revealRaf = 0;
        if (state.open) motion?.revealFocused(state, zoom);
      });
    };
    document.addEventListener("focusin", onFocusInReveal, true);
    document.addEventListener("focusout", stopDraftObserver, true);
    // WebKit can pan the whole page before the first visualViewport event.
    // Focus before the tap's default action, leaving native caret placement
    // intact. iPadOS can keep activeElement after hiding the keyboard, so
    // repeat preventScroll even when the user taps the same draft again.
    const webKitShell = fitViewport && isAppleTouchUA() ? appTarget?.current : null;
    const focusDraft = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0 || !(event.target instanceof Element)) return;
      const editor = event.target.closest<HTMLElement>("[contenteditable], textarea");
      if (
        editor?.matches(
          '.composer-editor[contenteditable="true"], textarea.composer-editor-pm:not([disabled], [readonly])',
        )
      ) {
        editor.focus({ preventScroll: true });
      }
    };
    webKitShell?.addEventListener("mousedown", focusDraft, true);
    return () => {
      disposed = true;
      unsubscribe();
      cancelAnimationFrame(revealRaf);
      webKitShell?.removeEventListener("mousedown", focusDraft, true);
      document.removeEventListener("focusin", onFocusInReveal, true);
      document.removeEventListener("focusout", stopDraftObserver, true);
      stopDraftObserver();
      motion?.dispose();
      for (const key of [
        "--kb-inset",
        "--kb-viewport-loss",
        "--kb-duration",
        "--kb-ease",
        "--vv-offset-top",
        "--keyboard-viewport-height",
      ]) {
        style.removeProperty(key);
      }
      delete el.dataset.kbState;
      delete el.dataset.kbOpen;
      delete el.dataset.shortViewport;
      const appEl = appTarget?.current ?? null;
      if (appEl) {
        delete appEl.dataset.portrait;
        delete appEl.dataset.kbOpen;
        delete appEl.dataset.mobileKeyboard;
      }
    };
  }, [active, appTarget, fitViewport, target, zoom]);
}

/** Backwards-compatible convenience hook returning net effective keyboard inset in CSS px. */
export function useKeyboardInset(active: boolean, zoom = 1): number {
  return useKeyboardValue(active, zoom, (kb) => kb.inset);
}
