import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useSyncExternalStore,
} from "react";
import type { ShellApi } from "./api.ts";
import { getKeyboardState, keyboardLayoutHeight, useKeyboardInset } from "./keyboard.ts";

export { useKeyboardInset };

export const ShellContext = createContext<ShellApi | null>(null);
export const TabVisibilityContext = createContext(false);
/** Single-pane phone conversations have their own back button in the floating header. */
export const MobileCompanionBack = createContext<(() => void) | null>(null);

/** True when the enclosing tab, Stage scope or keep-alive panel is hidden. */
export function useTabHidden(): boolean {
  return useContext(TabVisibilityContext);
}

export const FormTierContext = createContext<FormTier | null>(null);

interface TierChannel {
  tier: FormTier | null;
  listeners: Set<() => void>;
}

const shellTiers = new WeakMap<ShellApi, TierChannel>();
const noopUnsub = () => {};
const noopSubscribe = () => noopUnsub;

/** Active CSS zoom factor applied to `:root` (`1` when native Electron zoom handles scaling). */
let activeCssZoom = 1;
const cssZoomListeners = new Set<() => void>();

function subscribeCssZoom(cb: () => void): () => void {
  cssZoomListeners.add(cb);
  return () => {
    cssZoomListeners.delete(cb);
  };
}

function getCssZoomSnapshot(): number {
  return activeCssZoom;
}

function subscribeViewport(cb: () => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

function getViewportSnapshot(): { w: number; h: number } {
  return size;
}

function subscribeViewportAndZoom(cb: () => void): () => void {
  listeners.add(cb);
  cssZoomListeners.add(cb);
  return () => {
    listeners.delete(cb);
    cssZoomListeners.delete(cb);
  };
}

export interface DisplayScaleResolution {
  /** Effective user-requested display scale. */
  effectiveZoom: number;
  /** Zoom factor delegated to the native window/webFrame (`1` on Web/H5). */
  nativeZoom: number;
  /** CSS `zoom` applied to `:root` (`1` when native zoom handles scaling). */
  cssZoom: number;
}

export function resolveDisplayScale(zoom: number, hasNativeZoom: boolean): DisplayScaleResolution {
  const clamped = Number.isFinite(zoom) && zoom > 0 ? Math.max(0.5, Math.min(2.5, zoom)) : 1;
  if (hasNativeZoom) return { effectiveZoom: clamped, nativeZoom: clamped, cssZoom: 1 };
  return { effectiveZoom: clamped, nativeZoom: 1, cssZoom: clamped };
}

export function setActiveCssZoom(factor: number): void {
  const next = Number.isFinite(factor) && factor > 0 ? Math.max(0.5, Math.min(2.5, factor)) : 1;
  if (activeCssZoom === next) return;
  activeCssZoom = next;
  for (const listener of cssZoomListeners) listener();
}

export function getActiveCssZoom(): number {
  return activeCssZoom;
}

export function useCssZoom(): number {
  return useSyncExternalStore(subscribeCssZoom, getCssZoomSnapshot, getCssZoomSnapshot);
}

function getOrCreateChannel(api: ShellApi): TierChannel {
  let ch = shellTiers.get(api);
  if (!ch) {
    ch = { tier: null, listeners: new Set() };
    shellTiers.set(api, ch);
  }
  return ch;
}

/** Keeps sibling subtrees under `<ShellContext>` (such as `<OverlayLayer>`) and imperative helpers in lockstep with `<Shell>`'s hysteresis-stabilized `FormTier`. */
export function useSyncShellFormTier(api: ShellApi, tier: FormTier): void {
  const ch = getOrCreateChannel(api);
  ch.tier = tier;
  useLayoutEffect(() => {
    const channel = getOrCreateChannel(api);
    channel.tier = tier;
    for (const l of channel.listeners) l();
  }, [api, tier]);
  useEffect(() => {
    return () => {
      const channel = shellTiers.get(api);
      if (channel) {
        channel.tier = null;
        for (const l of channel.listeners) l();
      }
    };
  }, [api]);
}

export function getShellFormTier(api: ShellApi | null | undefined): FormTier | null {
  if (!api) return null;
  return shellTiers.get(api)?.tier ?? null;
}

export function useShell(): ShellApi {
  const s = useContext(ShellContext);
  if (!s) throw new Error("ShellContext missing");
  return s;
}

export function useFormTier(): FormTier {
  const ctxTier = useContext(FormTierContext);
  const shell = useContext(ShellContext);
  const prevRef = useRef<FormTier | undefined>(undefined);

  const subscribeTier = useCallback(
    (cb: () => void) => {
      if (ctxTier !== null) return noopUnsub;
      if (shell) {
        const ch = getOrCreateChannel(shell);
        ch.listeners.add(cb);
        // Also listen to viewport+zoom only while shell channel has not yet published a tier.
        if (ch.tier !== null) {
          return () => {
            ch.listeners.delete(cb);
          };
        }
        const unsubFallback = subscribeViewportAndZoom(cb);
        return () => {
          ch.listeners.delete(cb);
          unsubFallback();
        };
      }
      return subscribeViewportAndZoom(cb);
    },
    [ctxTier, shell],
  );

  const getTierSnapshot = useCallback((): FormTier => {
    if (ctxTier !== null) {
      prevRef.current = ctxTier;
      return ctxTier;
    }
    const synced = shell ? (shellTiers.get(shell)?.tier ?? null) : null;
    if (synced !== null) {
      prevRef.current = synced;
      return synced;
    }
    const z = activeCssZoom > 0 ? activeCssZoom : 1;
    const next = resolveFormTier(size.w / z, size.h / z, prevRef.current);
    prevRef.current = next;
    return next;
  }, [ctxTier, shell]);

  return useSyncExternalStore(subscribeTier, getTierSnapshot, getTierSnapshot);
}

/* Monotonic cooperative responsive shell (docs/en/architecture/clients.md · Responsive layout).
   All breakpoints are in effective CSS px after app zoom:
   - wide         (w ≥ 1040):             Rail + cooperative dual-dock (Left + Stage + Right)
   - medium-dock  (860 ≤ w < 1040):       Rail + mutual-exclusion single-dock (zero stage overlap)
   - medium-sheet (720 ≤ w < 860):        Rail + symmetric scrimmed glass side sheets
   - mobile       (w < 720, or w ≤ 900 && h ≤ 500): Native mobile shell (Hub ↔ Detail, bottom nav, bottom sheets) */
/** Fixed narrow destination rail width (CSS px). Never widen for verbose labels; shorten rail copy or truncate. */
export const RAIL = 54;
export const SB_FLOOR = 232;
export const RB_FLOOR = 248;
export const STAGE_DUAL_MIN = 480;
const STAGE_COMFORT = 560;
const WIDE_MIN = 1040;
const MEDIUM_DOCK_MIN = 860;
const MEDIUM_SHEET_MIN = 720;
const SHORT_LANDSCAPE_W = 900;
const SHORT_LANDSCAPE_H = 500;
const HYSTERESIS_PX = 8;

export type FormTier = "wide" | "medium-dock" | "medium-sheet" | "mobile";

export interface StageSplitCapability {
  /** `full`: arbitrary split tree (desktop/tablet ≥720px); `mobile-pair`: capped 2-pane split; `single`: too small to split. */
  mode: "full" | "mobile-pair" | "single";
  allowRow: boolean;
  allowCol: boolean;
  maxPanes: number;
  defaultDir: "row" | "col";
}

/**
 * Resolves stage split capabilities from effective CSS viewport dimensions and shell tier:
 * - Desktop & Tablet (`wide` / `medium-dock` / `medium-sheet`, w ≥ 720): full multi-pane 4-way splits.
 * - Unfolded square foldables (`640 ≤ w < 720 && h > 500`): capped 2-pane splits in both row and column directions.
 * - Portrait phones (`w < 640 && h > 500`): capped 2-pane vertical (top/bottom) splits.
 * - Wide short phone landscape (`w ≥ 560 && h ≤ 500`): capped 2-pane side-by-side splits.
 */
const CAP_FULL: StageSplitCapability = Object.freeze({
  mode: "full",
  allowRow: true,
  allowCol: true,
  maxPanes: Number.POSITIVE_INFINITY,
  defaultDir: "row",
});
const CAP_MOBILE_LANDSCAPE_ROW: StageSplitCapability = Object.freeze({
  mode: "mobile-pair",
  allowRow: true,
  allowCol: false,
  maxPanes: 2,
  defaultDir: "row",
});
const CAP_MOBILE_SINGLE: StageSplitCapability = Object.freeze({
  mode: "single",
  allowRow: false,
  allowCol: false,
  maxPanes: 1,
  defaultDir: "col",
});
const CAP_MOBILE_FOLDABLE: StageSplitCapability = Object.freeze({
  mode: "mobile-pair",
  allowRow: true,
  allowCol: true,
  maxPanes: 2,
  defaultDir: "row",
});
const CAP_MOBILE_PORTRAIT_COL: StageSplitCapability = Object.freeze({
  mode: "mobile-pair",
  allowRow: false,
  allowCol: true,
  maxPanes: 2,
  defaultDir: "col",
});

export function resolveStageSplitCapability(w: number, h: number, tier: FormTier): StageSplitCapability {
  if (tier !== "mobile") return CAP_FULL;
  if (h <= SHORT_LANDSCAPE_H) {
    return w >= 560 ? CAP_MOBILE_LANDSCAPE_ROW : CAP_MOBILE_SINGLE;
  }
  return w >= 640 ? CAP_MOBILE_FOLDABLE : CAP_MOBILE_PORTRAIT_COL;
}

function viewportSplitCapability(tier: FormTier, zoom: number): StageSplitCapability {
  if (tier !== "mobile") return CAP_FULL;
  // Let Stage fold the other pane while typing. Switching the split to
  // single or horizontal here would replace the focused pane mid-gesture.
  const stable = size.h / zoom <= SHORT_LANDSCAPE_H ? keyboardLayoutHeight(getKeyboardState(), size.w) : 0;
  return resolveStageSplitCapability(size.w / zoom, Math.max(size.h, stable) / zoom, tier);
}

export function currentStageSplitCapability(zoom?: number, api?: ShellApi | null): StageSplitCapability {
  const z = typeof zoom === "number" && Number.isFinite(zoom) && zoom > 0 ? zoom : activeCssZoom;
  const tier = currentFormTier(z, api);
  return viewportSplitCapability(tier, z);
}

export function useStageSplitCapability(): StageSplitCapability {
  const tier = useFormTier();
  const subscribe = tier === "mobile" ? subscribeViewportAndZoom : noopSubscribe;
  const getCap = useCallback(() => viewportSplitCapability(tier, activeCssZoom), [tier]);
  return useSyncExternalStore(subscribe, getCap, getCap);
}

export interface SeatInput {
  split?: boolean;
  sbw: number;
  rbw: number;
  /** Persisted user intent for the left sidebar on dock-capable viewports. */
  left: boolean;
  /** Persisted user intent for the right inspector on dock-capable viewports. */
  right?: boolean;
  /** Whether the active destination provides a left sidebar. Defaults to true. */
  hasSidebar?: boolean;
  /** Whether the active destination provides a right inspector. Defaults to true. */
  hasRight?: boolean;
  /** Whether the left destination rail is shown (false reclaims its 54px width). Defaults to true. */
  railVisible?: boolean;
  /** Active docked side in `medium-dock` when both intents are true. Defaults to "left". */
  dockPriority?: "left" | "right";
  /** Previous tier for small downward drag-resize hysteresis (omit for pure stateless evaluation). */
  prevTier?: FormTier;
  /** Whether a soft keyboard is currently open (prevents SHORT_LANDSCAPE false-positive tier flips on tablets). */
  keyboardOpen?: boolean;
  /** Pre-keyboard baseline height in effective CSS px (zoom-adjusted). */
  stableHeight?: number;
}

export interface Seats {
  w: number;
  h: number;
  tier: FormTier;
  /** True when the native mobile shell is active (`tier === "mobile"`). */
  compact: boolean;
  /** Left panel presentation mode. */
  left: "dock" | "sheet" | "hub";
  /** Right inspector presentation mode. */
  right: "dock" | "sheet" | "bottom-sheet";
  /** Effective docked left sidebar column width (0 when not docked or hidden). */
  leftW: number;
  /** Effective docked right sidebar column width (0 when not docked or hidden). */
  rightW: number;
  /** Whether the left sidebar currently occupies a docked grid column. */
  leftDocked: boolean;
  /** Whether the right inspector currently occupies a docked grid column. */
  rightDocked: boolean;
}

export interface ResolveFormTierOptions {
  /** When the soft keyboard is open, pass the pre-keyboard stable height so tablets don't flip to `mobile` mid-typing. */
  keyboardOpen?: boolean;
  stableHeight?: number;
}

/** Subscribe only where a height change could turn a tablet into a phone.
 * Include the full range in which a narrowing tablet retains its sheets. */
export function canKeyboardAffectTier(w: number, h: number): boolean {
  return w >= MEDIUM_SHEET_MIN - HYSTERESIS_PX && w <= SHORT_LANDSCAPE_W && h <= SHORT_LANDSCAPE_H;
}

export function resolveFormTier(w: number, h: number, prevTier?: FormTier, opts?: ResolveFormTierOptions): FormTier {
  const effectiveH = opts?.keyboardOpen && opts.stableHeight ? Math.max(h, opts.stableHeight) : h;
  if (w <= SHORT_LANDSCAPE_W && effectiveH <= SHORT_LANDSCAPE_H) return "mobile";
  const mobileCut = prevTier && prevTier !== "mobile" ? MEDIUM_SHEET_MIN - HYSTERESIS_PX : MEDIUM_SHEET_MIN;
  if (w < mobileCut) return "mobile";
  const medDockCut =
    prevTier === "medium-dock" || prevTier === "wide" ? MEDIUM_DOCK_MIN - HYSTERESIS_PX : MEDIUM_DOCK_MIN;
  if (w < medDockCut) return "medium-sheet";
  const wideCut = prevTier === "wide" ? WIDE_MIN - HYSTERESIS_PX : WIDE_MIN;
  if (w < wideCut) return "medium-dock";
  return "wide";
}

export function clampSidebarWidth(side: "left" | "right", value: number, viewportW: number): number {
  const floor = side === "left" ? SB_FLOOR : RB_FLOOR;
  const ceiling = Math.max(floor, Math.round(viewportW * 0.4));
  return Math.round(Math.max(floor, Math.min(value, ceiling)));
}

export interface SidebarResizeContext {
  viewportW: number;
  railVisible: boolean;
  /** True when the opposite sidebar is currently docked alongside this one (`wide` dual-dock). */
  otherDocked: boolean;
  /** Current rendered width of this sidebar (used as floor fallback inside downward hysteresis). */
  currentWidth: number;
  /** Current rendered width of the opposite docked sidebar (`0` when not docked). */
  otherWidth: number;
  /** Stored preferred width of the opposite sidebar (`rbw` when resizing left, `sbw` when resizing right). */
  otherPrefWidth: number;
}

export interface SidebarResizeBounds {
  min: number;
  max: number;
}

export interface SidebarResizeOutcome {
  /** Committed width for the dragged sidebar that `computeSeats` preserves without snap-back. */
  width: number;
  /** Resulting rendered width for the opposite docked sidebar (`0` when not docked). */
  otherWidth: number;
  /** Non-null when the opposite sidebar's stored preference must also commit so `computeSeats` preserves both widths. */
  commitOtherWidth: number | null;
}

export function getSidebarResizeBounds(side: "left" | "right", ctx: SidebarResizeContext): SidebarResizeBounds {
  const floor = side === "left" ? SB_FLOOR : RB_FLOOR;
  const otherFloor = side === "left" ? RB_FLOOR : SB_FLOOR;
  const railW = ctx.railVisible ? RAIL : 0;
  const avail = Math.max(0, ctx.viewportW - railW);
  const min = ctx.currentWidth > 0 ? Math.min(floor, Math.round(ctx.currentWidth)) : floor;
  const pctMax = Math.max(floor, Math.round(ctx.viewportW * 0.4));
  const stageBudget = ctx.otherDocked
    ? Math.floor(avail - STAGE_COMFORT - otherFloor)
    : Math.floor(avail - STAGE_COMFORT);
  const max = Math.max(min, Math.min(pctMax, stageBudget));
  return { min, max };
}

export function resolveSidebarResize(
  side: "left" | "right",
  desiredWidth: number,
  ctx: SidebarResizeContext,
): SidebarResizeOutcome {
  const bounds = getSidebarResizeBounds(side, ctx);
  const width = Math.round(Math.max(bounds.min, Math.min(desiredWidth, bounds.max)));
  if (!ctx.otherDocked) {
    return { width, otherWidth: 0, commitOtherWidth: null };
  }
  const otherSide = side === "left" ? "right" : "left";
  const otherFloor = side === "left" ? RB_FLOOR : SB_FLOOR;
  const railW = ctx.railVisible ? RAIL : 0;
  const avail = Math.max(0, ctx.viewportW - railW);
  const startOther = ctx.otherWidth > 0 ? Math.round(ctx.otherWidth) : otherFloor;
  const minOther = Math.min(otherFloor, startOther);
  const prefOther = clampSidebarWidth(otherSide, ctx.otherPrefWidth, ctx.viewportW);
  const roomForOther = Math.floor(avail - STAGE_COMFORT - width);
  const otherWidth =
    width + startOther + STAGE_COMFORT > avail ? Math.max(minOther, Math.min(startOther, roomForOther)) : startOther;
  const needsOtherCommit =
    otherWidth !== prefOther && (width + prefOther + STAGE_COMFORT > avail || startOther < prefOther);
  return {
    width,
    otherWidth,
    commitOtherWidth: needsOtherCommit ? otherWidth : null,
  };
}

export function computeSeats(w: number, h: number, o: SeatInput): Seats {
  const tier = resolveFormTier(
    w,
    h,
    o.prevTier,
    o.keyboardOpen !== undefined || o.stableHeight !== undefined
      ? {
          ...(o.keyboardOpen !== undefined ? { keyboardOpen: o.keyboardOpen } : {}),
          ...(o.stableHeight !== undefined ? { stableHeight: o.stableHeight } : {}),
        }
      : undefined,
  );
  const hasSidebar = o.hasSidebar ?? true;
  const hasRight = o.hasRight ?? true;
  const wantLeft = hasSidebar && o.left;
  const wantRight = hasRight && !!o.right;
  const priority = o.dockPriority ?? "left";

  if (tier === "mobile") {
    return {
      w,
      h,
      tier,
      compact: true,
      left: "hub",
      right: "bottom-sheet",
      leftW: 0,
      rightW: 0,
      leftDocked: false,
      rightDocked: false,
    };
  }

  if (tier === "medium-sheet") {
    return {
      w,
      h,
      tier,
      compact: false,
      left: "sheet",
      right: "sheet",
      leftW: 0,
      rightW: 0,
      leftDocked: false,
      rightDocked: false,
    };
  }

  // Sanitize saved widths to never fall below the dock floors (prevents stale narrow rbw/sbw from breaking dock).
  const prefLeft = clampSidebarWidth("left", o.sbw, w);
  const prefRight = clampSidebarWidth("right", o.rbw, w);
  const railW = o.railVisible === false ? 0 : RAIL;
  const avail = Math.max(0, w - railW);

  const comfort = o.split ? 632 : STAGE_COMFORT;
  if (tier === "medium-dock" || (o.split && wantLeft && wantRight && avail < SB_FLOOR + RB_FLOOR + comfort)) {
    const rightDocked = wantRight && (!wantLeft || priority === "right");
    const leftDocked = wantLeft && !rightDocked;
    // Gently yield preferred sidebar width toward floors so the reading stage stays generous when zoomed or narrow.
    const maxSingleLeft = Math.max(SB_FLOOR, avail - comfort);
    const maxSingleRight = Math.max(RB_FLOOR, avail - comfort);
    const leftW = leftDocked ? Math.round(Math.max(SB_FLOOR, Math.min(prefLeft, maxSingleLeft))) : 0;
    const rightW = rightDocked ? Math.round(Math.max(RB_FLOOR, Math.min(prefRight, maxSingleRight))) : 0;
    return {
      w,
      h,
      tier,
      compact: false,
      left: "dock",
      right: "dock",
      leftW,
      rightW,
      leftDocked,
      rightDocked,
    };
  }

  // tier === "wide": cooperative dual-dock. Both panels shrink proportionally toward their floors before stage yields.
  const leftDocked = wantLeft;
  const rightDocked = wantRight;
  let lw = leftDocked ? prefLeft : 0;
  let rw = rightDocked ? prefRight : 0;

  if (leftDocked && rightDocked) {
    const deficit = lw + rw + comfort - avail;
    if (deficit > 0) {
      const sbSlack = Math.max(0, lw - SB_FLOOR);
      const rbSlack = Math.max(0, rw - RB_FLOOR);
      const totalSlack = sbSlack + rbSlack;
      const takeSide = Math.min(deficit, totalSlack);
      if (totalSlack > 0) {
        lw -= takeSide * (sbSlack / totalSlack);
        rw -= takeSide * (rbSlack / totalSlack);
      }
    }
    // Safety clamp if viewport sits inside downward hysteresis band below WIDE_MIN
    const overFloor = lw + rw + STAGE_DUAL_MIN - avail;
    if (overFloor > 0) {
      const half = overFloor / 2;
      lw = Math.max(200, lw - half);
      rw = Math.max(220, rw - half);
    }
  } else if (leftDocked) {
    lw = Math.max(SB_FLOOR, Math.min(lw, Math.max(SB_FLOOR, avail - comfort)));
  } else if (rightDocked) {
    rw = Math.max(RB_FLOOR, Math.min(rw, Math.max(RB_FLOOR, avail - comfort)));
  }

  return {
    w,
    h,
    tier,
    compact: false,
    left: "dock",
    right: "dock",
    leftW: Math.round(lw),
    rightW: Math.round(rw),
    leftDocked,
    rightDocked,
  };
}

const listeners = new Set<() => void>();
let size = typeof window === "undefined" ? { w: 1440, h: 900 } : { w: window.innerWidth, h: window.innerHeight };
let resizeRaf: number | null = null;

function flushResize(): void {
  resizeRaf = null;
  const w = window.innerWidth;
  const h = window.innerHeight;
  if (size.w === w && size.h === h) return;
  size = { w, h };
  for (const l of listeners) l();
}

if (typeof window !== "undefined") {
  window.addEventListener("resize", (ev) => {
    if (listeners.size === 0 || !ev.isTrusted || typeof requestAnimationFrame !== "function") {
      if (resizeRaf !== null) {
        cancelAnimationFrame(resizeRaf);
        resizeRaf = null;
      }
      flushResize();
      return;
    }
    if (resizeRaf === null) {
      resizeRaf = requestAnimationFrame(flushResize);
    }
  });
}

export function getViewport(): { w: number; h: number } {
  return size;
}

/** Immediately reconciles cached viewport dimensions (e.g. right after native Electron `webFrame.setZoomFactor`). */
export function syncViewportNow(): void {
  if (typeof window === "undefined") return;
  flushResize();
}

export function currentFormTier(zoom?: number, api?: ShellApi | null): FormTier {
  const synced = getShellFormTier(api);
  if (synced !== null) return synced;
  const z = typeof zoom === "number" && Number.isFinite(zoom) && zoom > 0 ? zoom : activeCssZoom;
  return resolveFormTier(size.w / z, size.h / z);
}

export function useViewport(): { w: number; h: number } {
  return useSyncExternalStore(subscribeViewport, getViewportSnapshot, getViewportSnapshot);
}

/** True while the Settings overlay is running its exit fade animation before unmounting. */
export const SettingsClosingContext = createContext<boolean>(false);

export function useSettingsClosing(): boolean {
  return useContext(SettingsClosingContext);
}
