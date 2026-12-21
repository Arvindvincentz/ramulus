// Shared image stage utilities and interactive zoom/pan/rotate/backdrop viewport
// reused by both MediaPreview (workspace file preview) and ImageLightbox (message stream).
import {
  type CSSProperties,
  type MouseEvent as RMouseEvent,
  type PointerEvent as RPointerEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useLongPress } from "../../ui/use-long-press.ts";
import { useViewportZoomPan, type ViewportTransform } from "../../ui/use-viewport-zoom-pan.ts";
import { createWheelSwipeController } from "../../ui/use-wheel-swipe.ts";
import type { PreviewZoom } from "../preview/Controls.tsx";
import { forgetDecodedImageUrl, getCachedImageDim, isUrlDecoded, markUrlDecoded } from "./image-decode-cache.ts";
import { formatImageBytes, type ImageBackdrop, type ImageSlideDirection } from "./image-format.ts";
import { effectiveDevicePixelRatio } from "./image-policy.ts";

export { formatImageBytes, type ImageBackdrop, type ImageSlideDirection };

const MIN_REL_SCALE = 0.25;
const MAX_REL_SCALE = 16;
const ANIMATE_DURATION_MS = 200;
const MAX_COMMITTED_CSS_EDGE = 4096;
const MAX_COMMITTED_CSS_AREA = 12_000_000;
const SLIDE_EASE_EXPO = "cubic-bezier(0.16, 1, 0.3, 1)";
const SLIDE_EXIT_MS = 210;
const SLIDE_ENTER_MS = 235;
const SLIDE_RAPID_EXIT_MS = 145;
const SLIDE_RAPID_ENTER_MS = 170;
const SLIDE_NEUTRAL_EXIT_MS = 170;
const SLIDE_NEUTRAL_ENTER_MS = 195;
const HOLD_SLOW_DELAY_MS = 220;

interface VisibleSlideSnapshot {
  slideKey: string;
  src: string;
  width: number | null;
  height: number | null;
  rotation: number;
  flipH: boolean;
  bg: ImageBackdrop;
  pixelated: boolean;
  frameTransform: string;
}

interface HoldoverSlide extends VisibleSlideSnapshot {
  seq: number;
  dir: ImageSlideDirection;
  swipeStartX: number;
  swipeStartOpacity: number;
  rapid: boolean;
}

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
}

function canRunSlideWaapi(el: HTMLElement | null): el is HTMLElement {
  return Boolean(el && typeof el.animate === "function" && !prefersReducedMotion());
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function snapToDevicePixel(v: number, dpr: number): number {
  return Math.round(v * dpr) / dpr;
}

function inferVectorImage(isVector: boolean | undefined, src: string, alt: string): boolean {
  if (isVector !== undefined) return isVector;
  const lowerSrc = src.toLowerCase();
  if (lowerSrc.startsWith("data:image/svg+xml")) return true;
  return /\.svg(?:[?#]|$)/i.test(alt) || /\.svg(?:[?#]|$)/i.test(lowerSrc);
}

/**
 * Computes the layout scale to commit into `<img>` once a zoom gesture settles so Chromium,
 * Safari/WebKit, and SVG-in-`<img>` rasterize at full native sharpness without GPU upscaling blur.
 */
function computeCrispCommittedScale(targetScale: number, fitW: number | null, fitH: number | null): number {
  if (fitW === null || fitH === null || fitW <= 0 || fitH <= 0) return 1;
  if (targetScale <= 1.02) return 1;
  const maxByEdge = Math.min(MAX_COMMITTED_CSS_EDGE / fitW, MAX_COMMITTED_CSS_EDGE / fitH);
  const maxByArea = Math.sqrt(MAX_COMMITTED_CSS_AREA / (fitW * fitH));
  const maxSafe = Math.max(1, Math.min(maxByEdge, maxByArea));
  return Math.min(targetScale, maxSafe);
}

function computePresetRelScale(zoom: PreviewZoom, fitScale: number | null): number {
  if (zoom === "fit" || zoom === "fit-width") return 1;
  const targetAbs = Number(zoom) / 100;
  if (!Number.isFinite(targetAbs) || targetAbs <= 0) return 1;
  const raw = fitScale !== null && fitScale > 0 ? targetAbs / fitScale : targetAbs;
  return clamp(raw, MIN_REL_SCALE, MAX_REL_SCALE);
}

interface StageBox {
  width: number;
  height: number;
  padLeft: number;
  padTop: number;
}

/**
 * Copy any raster/SVG image Blob (PNG, JPEG, WebP, GIF, AVIF, SVG) to the system clipboard
 * by transcoding non-PNG formats to PNG via Canvas so ClipboardItem succeeds universally.
 */
export { copyImageBlobToClipboard } from "./image-clipboard.ts";

export function ImageStage({
  src,
  fallbackSrc,
  alt,
  imageKey,
  isVector,
  expectedSize,
  zoom,
  rotation,
  flipH = false,
  bg,
  pixelated = false,
  variant = "pane",
  resetToken = 0,
  retryToken = 0,
  failed = false,
  transitionDirection,
  onZoomChange,
  onNaturalSize,
  onFitPercentChange,
  onEffectivePercentChange,
  onGestureScaleChange,
  onPullProgress,
  onBackdropClick,
  onError,
  onSwipe,
  onPullDismiss,
  onLongPress,
  onContextMenu,
  onLongPressHaptic,
}: {
  src: string;
  fallbackSrc?: string | null | undefined;
  alt: string;
  imageKey?: string | undefined;
  isVector?: boolean | undefined;
  /** Optional known full-resolution dimensions used while a smaller preview thumbnail upgrades to full-res. */
  expectedSize?: { width: number; height: number } | null | undefined;
  zoom: PreviewZoom;
  rotation: number;
  flipH?: boolean | undefined;
  bg: ImageBackdrop;
  pixelated?: boolean | undefined;
  variant?: "pane" | "lightbox" | undefined;
  resetToken?: number | undefined;
  /** Incremented on explicit retry to remount `<img>` for previewUrl-only sources. */
  retryToken?: number | undefined;
  /** True when the current slide's loader failed; clears any frozen previous-slide ghost holdover. */
  failed?: boolean | undefined;
  /** Directional cue for adjacent slide transitions (`1` = next/enter from right, `-1` = prev/enter from left, `0` = neutral). */
  transitionDirection?: ImageSlideDirection | undefined;
  onZoomChange: (next: PreviewZoom) => void;
  onNaturalSize?: ((dim: { width: number; height: number }) => void) | undefined;
  onFitPercentChange?: ((percent: number) => void) | undefined;
  onEffectivePercentChange?: ((percent: number) => void) | undefined;
  onGestureScaleChange?: ((scale: number) => void) | undefined;
  onPullProgress?: ((pullY: number) => void) | undefined;
  onBackdropClick?: (() => void) | undefined;
  onError?: (() => void) | undefined;
  onSwipe?: ((dir: -1 | 1) => void) | undefined;
  onPullDismiss?: (() => void) | undefined;
  onLongPress?: ((event: { x: number; y: number; target: EventTarget | null }) => void) | undefined;
  onContextMenu?: ((event: { x: number; y: number; target: EventTarget | null }) => void) | undefined;
  onLongPressHaptic?: (() => void) | undefined;
}) {
  const slideKey = imageKey ?? alt;
  const activeSrc = src || fallbackSrc || "";

  const [natural, setNatural] = useState<{ width: number; height: number } | null>(() => getCachedImageDim(activeSrc));
  const [stageBox, setStageBox] = useState<StageBox | null>(null);
  const [decoded, setDecoded] = useState<{ slideKey: string; src: string } | null>(() =>
    activeSrc && isUrlDecoded(activeSrc) ? { slideKey, src: activeSrc } : null,
  );
  const [holdover, setHoldover] = useState<HoldoverSlide | null>(null);
  const [slowHold, setSlowHold] = useState(false);

  const scrollRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<HTMLDivElement>(null);
  const slideRef = useRef<HTMLDivElement>(null);
  const matRef = useRef<HTMLDivElement>(null);
  const ghostRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const initialWarmRef = useRef(Boolean(activeSrc && isUrlDecoded(activeSrc)));

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const zoomRef = useRef<PreviewZoom>(zoom);
  zoomRef.current = zoom;
  const slideKeyRef = useRef(slideKey);
  slideKeyRef.current = slideKey;
  const activeSrcRef = useRef(activeSrc);
  activeSrcRef.current = activeSrc;
  const stageBoxRef = useRef<StageBox | null>(stageBox);
  stageBoxRef.current = stageBox;

  const onZoomChangeRef = useRef(onZoomChange);
  onZoomChangeRef.current = onZoomChange;
  const onBackdropClickRef = useRef(onBackdropClick);
  onBackdropClickRef.current = onBackdropClick;
  const onEffectivePercentChangeRef = useRef(onEffectivePercentChange);
  onEffectivePercentChangeRef.current = onEffectivePercentChange;
  const onSwipeRef = useRef(onSwipe);
  onSwipeRef.current = onSwipe;

  const downOnBackdropRef = useRef(false);
  const longPressFiredRef = useRef(false);
  const interactingRef = useRef(false);
  const swipeOffsetActiveRef = useRef(false);
  const animatingRef = useRef(false);
  const committedScaleRef = useRef(1);
  const liveTransformRef = useRef<ViewportTransform>({ scale: 1, x: 0, y: 0 });
  const lastReportedEffectivePctRef = useRef<number | undefined>(undefined);
  const animTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const userGesturedSincePresetRef = useRef(false);
  const decodeSeqRef = useRef(0);
  const transitionSeqRef = useRef(0);
  const animatedExitSeqRef = useRef(0);
  const lastSlideSwitchAtRef = useRef(0);
  const lastVisibleSlideRef = useRef<VisibleSlideSnapshot | null>(null);
  const lastDragOffsetRef = useRef<{ x: number; opacity: number; at: number }>({ x: 0, opacity: 1, at: 0 });
  const pendingSwipeExitRef = useRef<{ dir: -1 | 1; startX: number; startOpacity: number; at: number } | null>(null);
  const enterAnimRef = useRef<Animation | null>(null);
  const exitAnimRef = useRef<Animation | null>(null);
  const exitFallbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const matSnapSlideKeyRef = useRef<string | null>(null);

  // Synchronously reconcile natural dimensions, warm decode hits, and outgoing ghost snapshots
  // during render when switching to a different image (zero blank flash, zero 1-frame size stretch).
  const [prevNaturalSlideKey, setPrevNaturalSlideKey] = useState(slideKey);
  if (prevNaturalSlideKey !== slideKey) {
    setPrevNaturalSlideKey(slideKey);
    committedScaleRef.current = 1;
    lastReportedEffectivePctRef.current = undefined;
    matSnapSlideKeyRef.current = slideKey;

    const cachedDim = activeSrc ? getCachedImageDim(activeSrc) : null;
    const nextIsWarm = Boolean(activeSrc && isUrlDecoded(activeSrc));
    initialWarmRef.current = nextIsWarm;
    setNatural(cachedDim);
    if (nextIsWarm) {
      setDecoded({ slideKey, src: activeSrc });
    }

    const now = typeof performance !== "undefined" ? performance.now() : Date.now();
    const swipeMeta =
      pendingSwipeExitRef.current && now - pendingSwipeExitRef.current.at <= 160 ? pendingSwipeExitRef.current : null;
    pendingSwipeExitRef.current = null;
    const resolvedDir: ImageSlideDirection =
      transitionDirection !== undefined && transitionDirection !== 0
        ? transitionDirection
        : (swipeMeta?.dir ?? transitionDirection ?? 0);
    const rapid = lastSlideSwitchAtRef.current > 0 && now - lastSlideSwitchAtRef.current < 210;
    lastSlideSwitchAtRef.current = now;

    // Keep the last ACTUALLY VISIBLE slide in holdover so rapid A -> B(cold) -> C never flashes blank.
    const snap = lastVisibleSlideRef.current;
    if (snap && snap.slideKey !== slideKey && snap.src && !failed) {
      const seq = ++transitionSeqRef.current;
      setHoldover({
        ...snap,
        seq,
        dir: resolvedDir,
        swipeStartX: nextIsWarm && swipeMeta ? swipeMeta.startX : 0,
        swipeStartOpacity: nextIsWarm && swipeMeta ? swipeMeta.startOpacity : 1,
        rapid,
      });
    } else {
      setHoldover(null);
    }
    setSlowHold(false);
  } else if (activeSrc && (decoded?.slideKey !== slideKey || decoded.src !== activeSrc) && isUrlDecoded(activeSrc)) {
    // Active src arrived (e.g. Lightbox pre-decoded blob URL) already decoded: reveal synchronously on this frame.
    const cachedDim = getCachedImageDim(activeSrc);
    if (cachedDim && (!natural || natural.width !== cachedDim.width || natural.height !== cachedDim.height)) {
      setNatural(cachedDim);
    }
    setDecoded({ slideKey, src: activeSrc });
  }

  // If the active slide fails while holding a previous slide's ghost snapshot (e.g. cold slide with empty activeSrc),
  // dismiss the holdover immediately so the previous slide never freezes behind the error banner.
  useEffect(() => {
    if (!failed) return;
    setHoldover(null);
    setSlowHold(false);
  }, [failed]);

  // Measure the inner available stage area synchronously before paint for accurate rotated Fit sizing and bounds clamping.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const measure = () => {
      const style = window.getComputedStyle(el);
      const padLeft = Number.parseFloat(style.paddingLeft) || 0;
      const padRight = Number.parseFloat(style.paddingRight) || 0;
      const padTop = Number.parseFloat(style.paddingTop) || 0;
      const padBottom = Number.parseFloat(style.paddingBottom) || 0;
      const width = Math.max(0, el.clientWidth - padLeft - padRight);
      const height = Math.max(0, el.clientHeight - padTop - padBottom);
      setStageBox((prev) =>
        prev &&
        Math.abs(prev.width - width) < 1 &&
        Math.abs(prev.height - height) < 1 &&
        Math.abs(prev.padLeft - padLeft) < 1 &&
        Math.abs(prev.padTop - padTop) < 1
          ? prev
          : { width, height, padLeft, padTop },
      );
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const rotated = Math.abs(rotation) % 180 !== 0;
  const vectorImage = inferVectorImage(isVector, activeSrc, alt);
  const dpr = effectiveDevicePixelRatio();

  const layoutSize =
    expectedSize && expectedSize.width > 0 && expectedSize.height > 0
      ? natural
        ? {
            width: Math.max(natural.width, expectedSize.width),
            height: Math.max(natural.height, expectedSize.height),
          }
        : expectedSize
      : natural;

  const rawFitScale =
    layoutSize && layoutSize.width > 0 && layoutSize.height > 0 && stageBox && stageBox.width > 0 && stageBox.height > 0
      ? Math.min(
          stageBox.width / (rotated ? layoutSize.height : layoutSize.width),
          stageBox.height / (rotated ? layoutSize.width : layoutSize.height),
        )
      : null;

  // Raster images never stretch past 100% in Fit mode (preventing blurry upscaled icons/snippets);
  // vector SVGs scale freely to fill the stage crisply.
  const fitScale = rawFitScale !== null ? (vectorImage ? rawFitScale : Math.min(1, rawFitScale)) : null;

  const fitScaleRef = useRef<number | null>(fitScale);
  fitScaleRef.current = fitScale;

  const fitPercent = fitScale !== null ? Math.max(1, Math.round(fitScale * 100)) : undefined;
  const fitPercentRef = useRef<number | undefined>(fitPercent);
  fitPercentRef.current = fitPercent;

  const fitWidth =
    layoutSize && fitScale !== null ? Math.max(1, snapToDevicePixel(layoutSize.width * fitScale, dpr)) : null;
  const fitHeight =
    layoutSize && fitScale !== null ? Math.max(1, snapToDevicePixel(layoutSize.height * fitScale, dpr)) : null;
  const fitDimsRef = useRef<{ width: number | null; height: number | null }>({ width: fitWidth, height: fitHeight });
  fitDimsRef.current = { width: fitWidth, height: fitHeight };
  const visualFitRef = useRef<{ width: number; height: number } | null>(null);
  visualFitRef.current =
    fitWidth !== null && fitHeight !== null
      ? { width: rotated ? fitHeight : fitWidth, height: rotated ? fitWidth : fitHeight }
      : null;

  useEffect(() => {
    if (natural) onNaturalSize?.(natural);
  }, [natural, onNaturalSize]);

  useEffect(() => {
    if (fitPercent !== undefined) onFitPercentChange?.(fitPercent);
  }, [fitPercent, onFitPercentChange]);

  const applyFrameDomRef = useRef<(t: ViewportTransform, interacting: boolean) => void>(() => {});

  const cancelAnimate = useCallback(() => {
    if (animTimerRef.current !== null) {
      clearTimeout(animTimerRef.current);
      animTimerRef.current = null;
    }
    animatingRef.current = false;
    scrollRef.current?.removeAttribute("data-animating");
  }, []);

  const triggerAnimate = useCallback(() => {
    if (animTimerRef.current !== null) {
      clearTimeout(animTimerRef.current);
    }
    const el = scrollRef.current;
    if (!el) return;
    animatingRef.current = true;
    el.setAttribute("data-animating", "true");
    animTimerRef.current = setTimeout(() => {
      animTimerRef.current = null;
      animatingRef.current = false;
      scrollRef.current?.removeAttribute("data-animating");
      // After preset/double-tap CSS transition finishes, commit native layout resolution for crisp pixels.
      if (mountedRef.current && !interactingRef.current) {
        applyFrameDomRef.current(liveTransformRef.current, false);
      }
    }, ANIMATE_DURATION_MS);
  }, []);

  useEffect(() => () => cancelAnimate(), [cancelAnimate]);

  // Clamp pan bounds cleanly: keep image centered along any axis smaller than the stage,
  // and prevent dragging the image completely off-screen when zoomed in.
  const clampTransform = useCallback((next: ViewportTransform): ViewportTransform => {
    const scale = clamp(next.scale, MIN_REL_SCALE, MAX_REL_SCALE);
    const box = stageBoxRef.current;
    const baseImg = visualFitRef.current;
    if (!box || box.width <= 0 || box.height <= 0 || !baseImg || baseImg.width <= 0 || baseImg.height <= 0) {
      return { scale, x: next.x, y: next.y };
    }
    const cx = box.padLeft + box.width / 2;
    const cy = box.padTop + box.height / 2;
    const scaledW = baseImg.width * scale;
    const scaledH = baseImg.height * scale;
    const maxDx = Math.max(0, (scaledW - box.width) / 2);
    const maxDy = Math.max(0, (scaledH - box.height) / 2);
    const clampedCx = clamp(next.x + scale * cx, cx - maxDx, cx + maxDx);
    const clampedCy = clamp(next.y + scale * cy, cy - maxDy, cy + maxDy);
    return {
      scale,
      x: clampedCx - scale * cx,
      y: clampedCy - scale * cy,
    };
  }, []);

  const reportEffectivePercent = useCallback((relScale: number) => {
    const fp = fitPercentRef.current;
    const pct = fp !== undefined ? Math.max(1, Math.round(fp * relScale)) : Math.max(1, Math.round(100 * relScale));
    if (lastReportedEffectivePctRef.current !== pct) {
      lastReportedEffectivePctRef.current = pct;
      onEffectivePercentChangeRef.current?.(pct);
    }
  }, []);

  // Imperative DOM updater invoked via coalesced rAF during active gestures (zero React re-renders per frame).
  // During gestures/animations `<img>` stays at its committed dimensions while the GPU animates `frameEl`;
  // once settled, `<img>` commits to crisp native layout dimensions so Chromium, WebKit, and SVG stay sharp.
  const applyFrameDom = useCallback(
    (
      t: ViewportTransform,
      interacting: boolean,
      layout?: { stageBox: StageBox | null; fitWidth: number | null; fitHeight: number | null },
    ) => {
      liveTransformRef.current = t;
      interactingRef.current = interacting;

      const scrollEl = scrollRef.current;
      const frameEl = frameRef.current;
      const imgEl = imgRef.current;
      const fW = layout ? layout.fitWidth : fitDimsRef.current.width;
      const fH = layout ? layout.fitHeight : fitDimsRef.current.height;
      const curDpr = effectiveDevicePixelRatio();

      if (scrollEl) {
        if (interacting) {
          cancelAnimate();
          scrollEl.setAttribute("data-interacting", "true");
        } else {
          scrollEl.removeAttribute("data-interacting");
        }
        const zoomedNow = Math.abs(t.scale - 1) > 0.02;
        scrollEl.setAttribute("data-fit", zoomedNow ? "false" : "true");
        if (t.scale > 1.02) {
          scrollEl.setAttribute("data-panning", interacting ? "active" : "ready");
        } else {
          scrollEl.removeAttribute("data-panning");
        }
      }

      let committed = committedScaleRef.current;
      if (fW === null || fH === null) {
        committed = 1;
        committedScaleRef.current = 1;
      } else if (!interacting && !animatingRef.current) {
        const nextCommitted = computeCrispCommittedScale(t.scale, fW, fH);
        if (Math.abs(nextCommitted - committed) > 0.005) {
          committed = nextCommitted;
          committedScaleRef.current = nextCommitted;
        }
      }

      if (imgEl && fW !== null && fH !== null) {
        const targetW = `${Math.max(1, snapToDevicePixel(fW * committed, curDpr))}px`;
        const targetH = `${Math.max(1, snapToDevicePixel(fH * committed, curDpr))}px`;
        if (imgEl.style.width !== targetW) imgEl.style.width = targetW;
        if (imgEl.style.height !== targetH) imgEl.style.height = targetH;
      }

      if (frameEl) {
        const box = layout ? layout.stageBox : stageBoxRef.current;
        const relScale = committed > 0 ? t.scale / committed : t.scale;
        const fx = (box?.width ?? 0) / 2;
        const fy = (box?.height ?? 0) / 2;
        const rawTx = t.x + (t.scale - 1) * (box?.padLeft ?? 0) + (t.scale - relScale) * fx;
        const rawTy = t.y + (t.scale - 1) * (box?.padTop ?? 0) + (t.scale - relScale) * fy;
        const tx = interacting ? rawTx : snapToDevicePixel(rawTx, curDpr);
        const ty = interacting ? rawTy : snapToDevicePixel(rawTy, curDpr);
        const relIsOne = Math.abs(relScale - 1) < 0.0005;
        const isIdentity = relIsOne && Math.abs(tx) < 0.05 && Math.abs(ty) < 0.05;
        frameEl.style.opacity = "";
        if (isIdentity && !interacting) {
          frameEl.style.transform = "";
          frameEl.style.willChange = "";
        } else if (relIsOne && !interacting) {
          frameEl.style.transform = `translate3d(${tx}px, ${ty}px, 0)`;
          frameEl.style.willChange = "";
        } else {
          frameEl.style.transform = `translate3d(${tx}px, ${ty}px, 0) scale(${relScale})`;
          frameEl.style.willChange = interacting ? "transform" : "";
        }
      }

      reportEffectivePercent(t.scale);
    },
    [cancelAnimate, reportEffectivePercent],
  );
  applyFrameDomRef.current = applyFrameDom;

  const handleLiveTransform = useCallback(
    (next: ViewportTransform, meta: { interacting: boolean }) => {
      if (meta.interacting) {
        userGesturedSincePresetRef.current = true;
      }
      applyFrameDom(next, meta.interacting);
    },
    [applyFrameDom],
  );

  const handleSingleTap = useCallback(() => {
    if (downOnBackdropRef.current && liveTransformRef.current.scale <= 1.02) {
      onBackdropClickRef.current?.();
    }
  }, []);

  const applySwipeOffset = useCallback(
    (dx: number, interacting: boolean) => {
      const scrollEl = scrollRef.current;
      const frameEl = frameRef.current;
      if (!scrollEl || !frameEl) return;
      if (liveTransformRef.current.scale > 1.02) {
        swipeOffsetActiveRef.current = false;
        return;
      }
      if (interacting && Math.abs(dx) > 0.5) {
        cancelAnimate();
        swipeOffsetActiveRef.current = true;
        const damped = Math.sign(dx) * Math.min(96, Math.abs(dx) * 0.42);
        const dragOpacity = Math.max(0.68, 1 - Math.abs(damped) / 360);
        lastDragOffsetRef.current = {
          x: damped,
          opacity: dragOpacity,
          at: typeof performance !== "undefined" ? performance.now() : Date.now(),
        };
        scrollEl.setAttribute("data-interacting", "true");
        frameEl.style.transform = `translate3d(${damped}px, 0, 0)`;
        frameEl.style.opacity = String(dragOpacity);
        frameEl.style.willChange = "transform";
      } else if (swipeOffsetActiveRef.current) {
        swipeOffsetActiveRef.current = false;
        scrollEl.removeAttribute("data-interacting");
        triggerAnimate();
        applyFrameDomRef.current(liveTransformRef.current, false);
      }
    },
    [cancelAnimate, triggerAnimate],
  );

  const handleSwipeProgress = useCallback(
    (dx: number, meta: { interacting: boolean }) => {
      applySwipeOffset(dx, meta.interacting);
    },
    [applySwipeOffset],
  );

  const longPress = useLongPress({
    enabled: Boolean(onLongPress),
    onLongPress: (ev) => {
      longPressFiredRef.current = true;
      onLongPress?.(ev);
    },
    ...(onLongPressHaptic ? { haptic: onLongPressHaptic } : {}),
  });

  const gestureResetRef = useRef<() => void>(() => {});
  const gestureZoomAtRef = useRef<(scale: number, x: number, y: number) => void>(() => {});

  // Unified double-click / double-tap handler (no conflicting React onDoubleClick).
  const handleDoubleTap = useCallback(
    (pt: { x: number; y: number }) => {
      const cur = liveTransformRef.current;
      userGesturedSincePresetRef.current = true;
      if (Math.abs(cur.scale - 1) > 0.02) {
        triggerAnimate();
        if (zoomRef.current !== "fit") {
          onZoomChangeRef.current("fit");
        }
        gestureResetRef.current();
        return;
      }
      const fs = fitScaleRef.current;
      const fp = fitPercentRef.current;
      const targetRel =
        fs !== null && fs > 0
          ? fp !== undefined && fp >= 195
            ? 2
            : fp !== undefined && fp >= 95
              ? clamp(2 / fs, MIN_REL_SCALE, MAX_REL_SCALE)
              : clamp(1 / fs, MIN_REL_SCALE, MAX_REL_SCALE)
          : 2;
      triggerAnimate();
      gestureZoomAtRef.current(targetRel, pt.x, pt.y);
    },
    [triggerAnimate],
  );

  const emitSwipe = useCallback((dir: -1 | 1) => {
    const now = typeof performance !== "undefined" ? performance.now() : Date.now();
    const drag = lastDragOffsetRef.current;
    const freshDrag = now - drag.at <= 140 && Math.abs(drag.x) > 1;
    pendingSwipeExitRef.current = {
      dir,
      startX: freshDrag ? drag.x : 0,
      startOpacity: freshDrag ? drag.opacity : 1,
      at: now,
    };
    lastDragOffsetRef.current = { x: 0, opacity: 1, at: 0 };
    swipeOffsetActiveRef.current = false;
    onSwipeRef.current?.(dir);
  }, []);

  const gesture = useViewportZoomPan({
    minScale: MIN_REL_SCALE,
    maxScale: MAX_REL_SCALE,
    baseScale: 1,
    doubleTapMs: 280,
    allowPanAtBase: false,
    enableMousePan: true,
    deferStateDuringGesture: true,
    clampTransform,
    onLiveTransform: handleLiveTransform,
    onSingleTap: handleSingleTap,
    onDoubleTap: handleDoubleTap,
    ...(onSwipe ? { onSwipe: emitSwipe, onSwipeProgress: handleSwipeProgress } : {}),
    ...(onPullDismiss ? { onPullDismiss } : {}),
  });

  gestureResetRef.current = gesture.reset;
  gestureZoomAtRef.current = gesture.zoomAt;

  const gestureZoomByWheelRef = useRef(gesture.zoomByWheel);
  gestureZoomByWheelRef.current = gesture.zoomByWheel;
  const gesturePanByWheelRef = useRef(gesture.panByWheel);
  gesturePanByWheelRef.current = gesture.panByWheel;
  const gestureSetTransformRef = useRef(gesture.setTransform);
  gestureSetTransformRef.current = gesture.setTransform;

  // Apply toolbar zoom presets, explicit resets, and slide switches synchronously before paint onto the single GPU transform.
  const prevPresetRef = useRef<{ slideKey: string; zoom: PreviewZoom; resetToken: number } | null>(null);
  useLayoutEffect(() => {
    const prev = prevPresetRef.current;
    prevPresetRef.current = { slideKey, zoom, resetToken };

    const slideChanged = prev !== null && prev.slideKey !== slideKey;
    const isInitialMount = prev === null;

    if (slideChanged) {
      cancelAnimate();
      userGesturedSincePresetRef.current = false;
      gestureResetRef.current();
      return;
    }

    if (isInitialMount && (zoom === "fit" || zoom === "fit-width")) {
      return;
    }

    const presetChanged = prev !== null && (prev.zoom !== zoom || prev.resetToken !== resetToken);
    if (!isInitialMount && !presetChanged) {
      return;
    }

    userGesturedSincePresetRef.current = false;
    if (!isInitialMount) {
      triggerAnimate();
    }
    if (zoom === "fit" || zoom === "fit-width") {
      gestureResetRef.current();
    } else {
      const targetRel = computePresetRelScale(zoom, fitScaleRef.current);
      const box = stageBoxRef.current;
      const cx = box ? box.padLeft + box.width / 2 : 0;
      const cy = box ? box.padTop + box.height / 2 : 0;
      gestureZoomAtRef.current(targetRel, cx, cy);
    }
  }, [slideKey, zoom, resetToken, cancelAnimate, triggerAnimate]);

  // Resync preset scale silently when fitScale resolves (e.g. image loaded or rotated while a numeric preset is active).
  useEffect(() => {
    if (fitScale === null) return;
    if (zoom !== "fit" && zoom !== "fit-width" && !userGesturedSincePresetRef.current) {
      const targetRel = computePresetRelScale(zoom, fitScale);
      const cur = liveTransformRef.current;
      if (Math.abs(cur.scale - targetRel) > 0.005) {
        const box = stageBox;
        const cx = box ? box.padLeft + box.width / 2 : 0;
        const cy = box ? box.padTop + box.height / 2 : 0;
        gestureZoomAtRef.current(targetRel, cx, cy);
        return;
      }
    }
    // Re-clamp current transform on viewport resize or 90deg rotation so bounds stay exact.
    if (!interactingRef.current) {
      const cur = liveTransformRef.current;
      const clamped = clampTransform(cur);
      if (Math.abs(clamped.x - cur.x) > 0.5 || Math.abs(clamped.y - cur.y) > 0.5) {
        gestureSetTransformRef.current(clamped);
      } else {
        reportEffectivePercent(cur.scale);
      }
    }
  }, [fitScale, zoom, stageBox, clampTransform, reportEffectivePercent]);

  // Report gesture scale relative to the active toolbar preset so both MediaPreview and ImageLightbox stay exact.
  const presetRelScale = computePresetRelScale(zoom, fitScale);
  useEffect(() => {
    const rel = presetRelScale > 0 ? gesture.transform.scale / presetRelScale : gesture.transform.scale;
    const snapped = Math.abs(rel - 1) < 0.005 ? 1 : rel;
    onGestureScaleChange?.(snapped);
  }, [gesture.transform.scale, presetRelScale, onGestureScaleChange]);

  // Non-passive wheel listener: continuous cursor-anchored exponential zoom on Ctrl/Meta+wheel (and macOS trackpad pinch),
  // smooth 2-finger trackpad panning when zoomed in, and inertial-locked 2-finger horizontal swipe paging at fit scale.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const wheelSwipe = createWheelSwipeController({
      onSwipe: (dir) => {
        emitSwipe(dir);
      },
      onProgress: (offsetPx, interacting) => {
        if (!onSwipeRef.current || liveTransformRef.current.scale > 1.02) return;
        applySwipeOffset(offsetPx / 0.42, interacting);
      },
    });
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        wheelSwipe.reset();
        cancelAnimate();
        userGesturedSincePresetRef.current = true;
        const rect = el.getBoundingClientRect();
        gestureZoomByWheelRef.current(e.deltaY, e.clientX - rect.left, e.clientY - rect.top, {
          ctrlKey: e.ctrlKey,
        });
        return;
      }
      if (liveTransformRef.current.scale > 1.02 && (e.deltaX !== 0 || e.deltaY !== 0)) {
        e.preventDefault();
        wheelSwipe.reset();
        cancelAnimate();
        userGesturedSincePresetRef.current = true;
        gesturePanByWheelRef.current(-e.deltaX, -e.deltaY);
        return;
      }
      if (onSwipeRef.current && liveTransformRef.current.scale <= 1.02) {
        wheelSwipe.handleWheel(e);
      }
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      el.removeEventListener("wheel", onWheel);
      wheelSwipe.dispose();
    };
  }, [applySwipeOffset, cancelAnimate, emitSwipe]);

  const activeTransform = interactingRef.current ? liveTransformRef.current : gesture.transform;
  const activePullY = onPullDismiss && activeTransform.scale <= 1.02 ? gesture.pullY : 0;
  const effectiveZoomed = Math.abs(activeTransform.scale - 1) > 0.02;

  useEffect(() => {
    onPullProgress?.(activePullY);
  }, [activePullY, onPullProgress]);

  // Sync DOM transform & pull-to-dismiss without clobbering active live rAF transforms on parent re-renders.
  useLayoutEffect(() => {
    const frameEl = frameRef.current;
    if (!frameEl) return;
    if (activePullY > 0) {
      frameEl.style.transform = `translateY(${activePullY}px) scale(${Math.max(0.92, 1 - activePullY / 1400)})`;
      frameEl.style.opacity = String(Math.max(0.45, 1 - activePullY / 260));
      frameEl.style.willChange = "transform";
      return;
    }
    applyFrameDom(interactingRef.current ? liveTransformRef.current : gesture.transform, interactingRef.current, {
      stageBox,
      fitWidth,
      fitHeight,
    });
  }, [activePullY, gesture.transform, stageBox, fitWidth, fitHeight, applyFrameDom]);

  const revealAfterDecode = useCallback((imgEl: HTMLImageElement, capturedSlideKey: string, capturedSrc: string) => {
    const seq = ++decodeSeqRef.current;
    const commitLoaded = () => {
      if (
        !mountedRef.current ||
        imgRef.current !== imgEl ||
        activeSrcRef.current !== capturedSrc ||
        decodeSeqRef.current !== seq ||
        slideKeyRef.current !== capturedSlideKey
      )
        return;
      const dim =
        imgEl.naturalWidth > 0 && imgEl.naturalHeight > 0
          ? { width: imgEl.naturalWidth, height: imgEl.naturalHeight }
          : null;
      markUrlDecoded(capturedSrc, dim);
      if (dim) {
        setNatural((prev) => (prev && prev.width === dim.width && prev.height === dim.height ? prev : dim));
      }
      setDecoded({ slideKey: capturedSlideKey, src: capturedSrc });
    };
    if (isUrlDecoded(capturedSrc)) {
      commitLoaded();
      return;
    }
    if (typeof imgEl.decode === "function") {
      void imgEl.decode().then(commitLoaded, () => {
        if (imgEl.naturalWidth > 0) commitLoaded();
      });
    } else {
      commitLoaded();
    }
  }, []);

  // Detect already-complete cached images (e.g. warm pooled URLs) so decode-before-reveal never stalls.
  useLayoutEffect(() => {
    if (!activeSrc) return;
    const imgEl = imgRef.current;
    if (!imgEl?.complete || imgEl.naturalWidth <= 0) return;
    if (imgEl.naturalHeight > 0) {
      const dim = { width: imgEl.naturalWidth, height: imgEl.naturalHeight };
      setNatural((prev) => (prev && prev.width === dim.width && prev.height === dim.height ? prev : dim));
    }
    if (decoded?.slideKey !== slideKey || decoded.src !== activeSrc) {
      revealAfterDecode(imgEl, slideKey, activeSrc);
    }
  }, [activeSrc, slideKey, decoded?.slideKey, decoded?.src, revealAfterDecode]);

  const handlePointerDown = (e: RPointerEvent<HTMLDivElement>) => {
    cancelAnimate();
    longPressFiredRef.current = false;
    const target = e.target;
    downOnBackdropRef.current = !(target instanceof Element && target.closest(".preview-image-mat"));
    longPress.onPointerDown(e);
    gesture.onPointerDown(e);
  };

  const handlePointerMove = (e: RPointerEvent<HTMLDivElement>) => {
    longPress.onPointerMove(e);
    gesture.onPointerMove(e);
  };

  const handlePointerUp = (e: RPointerEvent<HTMLDivElement>) => {
    longPress.onPointerUp(e);
    if (longPressFiredRef.current) {
      longPressFiredRef.current = false;
      gesture.onPointerCancel(e);
      return;
    }
    gesture.onPointerUp(e);
  };

  const handlePointerCancel = (e: RPointerEvent<HTMLDivElement>) => {
    longPress.onPointerCancel(e);
    gesture.onPointerCancel(e);
  };

  const handleContextMenu = (e: RMouseEvent<HTMLDivElement>) => {
    if (!onContextMenu && !onLongPress) return;
    e.preventDefault();
    onContextMenu?.({ x: e.clientX, y: e.clientY, target: e.target });
  };

  // Keep <img> layout size synchronized with the settled crisp committedScale (never mutated mid-gesture).
  const committedScale = fitWidth !== null && fitHeight !== null ? committedScaleRef.current : 1;
  const imgWidthPx = fitWidth !== null ? Math.max(1, snapToDevicePixel(fitWidth * committedScale, dpr)) : null;
  const imgHeightPx = fitHeight !== null ? Math.max(1, snapToDevicePixel(fitHeight * committedScale, dpr)) : null;
  const imgStyle: CSSProperties | undefined =
    imgWidthPx !== null && imgHeightPx !== null
      ? {
          width: imgWidthPx,
          height: imgHeightPx,
          maxWidth: "none",
          maxHeight: "none",
        }
      : {
          maxWidth: "100%",
          maxHeight: "100%",
          objectFit: "contain",
        };

  const matTransforms: string[] = [];
  if (rotation) matTransforms.push(`rotate(${rotation}deg)`);
  if (flipH) matTransforms.push("scaleX(-1)");
  const matStyle: CSSProperties | undefined = matTransforms.length ? { transform: matTransforms.join(" ") } : undefined;
  const isLightbox = variant === "lightbox";
  // Once any version (fallback thumb or full-res) of this slideKey has decoded, keep data-loaded="true"
  // so upgrading fallbackSrc -> src NEVER blanks out the visible image.
  const isLoaded = Boolean(activeSrc && decoded?.slideKey === slideKey);
  const holdoverPhase: "holding" | "exiting" | null = holdover ? (isLoaded ? "exiting" : "holding") : null;
  const snapMatNow = matSnapSlideKeyRef.current === slideKey;

  // Snapshot the live visible slide so the next adjacent switch can cross-slide smoothly from its exact pixels.
  if (isLoaded && activeSrc) {
    lastVisibleSlideRef.current = {
      slideKey,
      src: activeSrc,
      width: imgWidthPx,
      height: imgHeightPx,
      rotation,
      flipH,
      bg,
      pixelated,
      frameTransform: frameRef.current?.style.transform ?? "",
    };
  }

  useLayoutEffect(() => {
    if (!isLoaded || !activeSrc) return;
    lastVisibleSlideRef.current = {
      slideKey,
      src: activeSrc,
      width: imgWidthPx,
      height: imgHeightPx,
      rotation,
      flipH,
      bg,
      pixelated,
      frameTransform: frameRef.current?.style.transform ?? "",
    };
  }, [activeSrc, bg, flipH, imgHeightPx, imgWidthPx, isLoaded, pixelated, rotation, slideKey]);

  // Clear one-frame mat rotation snap attribute after the new slide paints so future rotates stay smooth.
  useEffect(() => {
    if (matSnapSlideKeyRef.current !== slideKey) return;
    const matEl = matRef.current;
    let rafId: number | null = null;
    const clearSnap = () => {
      if (matSnapSlideKeyRef.current === slideKey) {
        matSnapSlideKeyRef.current = null;
      }
      matEl?.removeAttribute("data-snap");
    };
    if (typeof requestAnimationFrame === "function") {
      rafId = requestAnimationFrame(clearSnap);
      return () => {
        if (rafId !== null) cancelAnimationFrame(rafId);
      };
    }
    clearSnap();
    return undefined;
  }, [slideKey]);

  // Calmly soften the held previous slide only if the next remote slide takes noticeably long (>220ms).
  const holdingSeq = holdoverPhase === "holding" ? (holdover?.seq ?? 0) : 0;
  useEffect(() => {
    if (holdingSeq === 0) {
      setSlowHold(false);
      return;
    }
    const timer = setTimeout(() => {
      if (mountedRef.current) setSlowHold(true);
    }, HOLD_SLOW_DELAY_MS);
    return () => clearTimeout(timer);
  }, [holdingSeq]);

  // Synchronized GPU WAAPI cross-slide choreography: runs strictly on transform + opacity before paint.
  useLayoutEffect(() => {
    if (!holdover || holdoverPhase !== "exiting") return;
    if (animatedExitSeqRef.current === holdover.seq) return;
    animatedExitSeqRef.current = holdover.seq;

    if (exitFallbackTimerRef.current !== null) {
      clearTimeout(exitFallbackTimerRef.current);
      exitFallbackTimerRef.current = null;
    }
    exitAnimRef.current?.cancel();
    exitAnimRef.current = null;
    enterAnimRef.current?.cancel();
    enterAnimRef.current = null;

    const ghostEl = ghostRef.current;
    const slideEl = slideRef.current;
    const seq = holdover.seq;

    if (!canRunSlideWaapi(ghostEl) || !canRunSlideWaapi(slideEl)) {
      setHoldover((prev) => (prev?.seq === seq ? null : prev));
      return;
    }

    const stageW = stageBoxRef.current?.width || scrollRef.current?.clientWidth || 720;
    const dir = holdover.dir;
    const exitDist = clamp(Math.round(stageW * 0.08), 32, 72);
    const enterDist = clamp(Math.round(stageW * 0.095), 36, 84);
    const exitDuration = dir === 0 ? SLIDE_NEUTRAL_EXIT_MS : holdover.rapid ? SLIDE_RAPID_EXIT_MS : SLIDE_EXIT_MS;
    const enterDuration = dir === 0 ? SLIDE_NEUTRAL_ENTER_MS : holdover.rapid ? SLIDE_RAPID_ENTER_MS : SLIDE_ENTER_MS;

    const exitKeyframes: Keyframe[] =
      dir !== 0
        ? [
            {
              opacity: holdover.swipeStartOpacity,
              transform: `translate3d(${holdover.swipeStartX}px, 0, 0) scale(1)`,
            },
            {
              opacity: 0,
              transform: `translate3d(${-dir * exitDist}px, 0, 0) scale(0.976)`,
            },
          ]
        : [
            { opacity: 1, transform: "scale(1)" },
            { opacity: 0, transform: "scale(0.984)" },
          ];

    const enterKeyframes: Keyframe[] =
      dir !== 0
        ? [
            { opacity: 0.01, transform: `translate3d(${dir * enterDist}px, 0, 0) scale(0.986)` },
            { opacity: 1, transform: "translate3d(0, 0, 0) scale(1)" },
          ]
        : [
            { opacity: 0.01, transform: "scale(0.988)" },
            { opacity: 1, transform: "scale(1)" },
          ];

    const clearGhost = () => {
      if (exitFallbackTimerRef.current !== null) {
        clearTimeout(exitFallbackTimerRef.current);
        exitFallbackTimerRef.current = null;
      }
      if (mountedRef.current) {
        setHoldover((prev) => (prev?.seq === seq ? null : prev));
      }
    };

    try {
      const exitAnim = ghostEl.animate(exitKeyframes, {
        duration: exitDuration,
        easing: SLIDE_EASE_EXPO,
        fill: "forwards",
      });
      exitAnim.finished?.catch?.(() => {});
      exitAnimRef.current = exitAnim;
      exitAnim.onfinish = clearGhost;
      exitFallbackTimerRef.current = setTimeout(clearGhost, exitDuration + 80);

      const enterAnim = slideEl.animate(enterKeyframes, {
        duration: enterDuration,
        easing: SLIDE_EASE_EXPO,
        fill: "none",
      });
      enterAnim.finished?.catch?.(() => {});
      enterAnimRef.current = enterAnim;
      const clearEnter = () => {
        if (enterAnimRef.current === enterAnim) enterAnimRef.current = null;
      };
      enterAnim.onfinish = clearEnter;
      enterAnim.oncancel = clearEnter;
    } catch {
      clearGhost();
    }
  }, [holdover, holdoverPhase]);

  useEffect(
    () => () => {
      if (exitFallbackTimerRef.current !== null) {
        clearTimeout(exitFallbackTimerRef.current);
        exitFallbackTimerRef.current = null;
      }
      exitAnimRef.current?.cancel();
      enterAnimRef.current?.cancel();
    },
    [],
  );

  const ghostMatTransforms: string[] = [];
  if (holdover?.rotation) ghostMatTransforms.push(`rotate(${holdover.rotation}deg)`);
  if (holdover?.flipH) ghostMatTransforms.push("scaleX(-1)");
  const ghostMatStyle: CSSProperties | undefined = ghostMatTransforms.length
    ? { transform: ghostMatTransforms.join(" ") }
    : undefined;
  const ghostImgStyle: CSSProperties | undefined =
    holdover && holdover.width !== null && holdover.height !== null
      ? {
          width: holdover.width,
          height: holdover.height,
          maxWidth: "none",
          maxHeight: "none",
        }
      : {
          maxWidth: "100%",
          maxHeight: "100%",
          objectFit: "contain",
        };
  // Suppress redundant CSS opacity transition on the live mat when WAAPI cross-slide or warm Frame-0 owns the reveal.
  const instantReveal = Boolean(isLoaded && (holdover !== null || initialWarmRef.current));

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: interactive gesture stage supporting zoom/pan/swipe/long-press/context menu
    <div
      ref={scrollRef}
      className="preview-scroll preview-image"
      data-variant={variant}
      data-fit={!effectiveZoomed}
      data-bg={isLightbox ? undefined : bg}
      data-pixelated={pixelated ? "true" : undefined}
      data-panning={activeTransform.scale > 1.02 ? (gesture.dragging ? "active" : "ready") : undefined}
      data-pressing={longPress.pressing ? "true" : undefined}
      data-transitioning={holdoverPhase === "exiting" ? "true" : undefined}
      data-gesture-lock="all"
      style={{ touchAction: "none" }}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerCancel}
      onContextMenu={onContextMenu || onLongPress ? handleContextMenu : undefined}
    >
      <div ref={frameRef} className="preview-image-frame" data-rotated={rotated ? "true" : undefined}>
        {activeSrc ? (
          <div ref={slideRef} className="preview-image-slide">
            <div
              ref={matRef}
              className="preview-image-mat"
              data-bg={isLightbox ? bg : undefined}
              data-sized={fitWidth !== null ? "true" : undefined}
              data-loaded={isLoaded ? "true" : undefined}
              data-instant={instantReveal ? "true" : undefined}
              data-snap={snapMatNow ? "true" : undefined}
              style={matStyle}
            >
              <img
                key={retryToken}
                ref={imgRef}
                src={activeSrc}
                alt={alt}
                draggable={false}
                decoding="async"
                data-loaded={isLoaded ? "true" : undefined}
                data-instant={instantReveal ? "true" : undefined}
                data-pixelated={pixelated ? "true" : undefined}
                style={imgStyle}
                onLoad={(e) => {
                  const imgEl = e.currentTarget;
                  const dim = { width: imgEl.naturalWidth, height: imgEl.naturalHeight };
                  if (dim.width > 0 && dim.height > 0) {
                    setNatural(dim);
                  }
                  revealAfterDecode(imgEl, slideKey, activeSrc);
                }}
                onError={(e) => {
                  if (e.currentTarget !== imgRef.current || activeSrcRef.current !== activeSrc) return;
                  decodeSeqRef.current++;
                  forgetDecodedImageUrl(activeSrc);
                  setDecoded(null);
                  setHoldover(null);
                  onError?.();
                }}
              />
            </div>
          </div>
        ) : null}
      </div>
      {holdover ? (
        <div
          key={holdover.seq}
          ref={ghostRef}
          className="preview-image-ghost"
          data-phase={holdoverPhase ?? undefined}
          data-pending-slow={slowHold ? "true" : undefined}
          aria-hidden="true"
        >
          <div
            className="preview-image-ghost-frame"
            style={holdover.frameTransform ? { transform: holdover.frameTransform } : undefined}
          >
            <div
              className="preview-image-ghost-mat"
              data-bg={isLightbox ? holdover.bg : undefined}
              data-sized={holdover.width !== null ? "true" : undefined}
              style={ghostMatStyle}
            >
              <img
                src={holdover.src}
                alt=""
                draggable={false}
                data-pixelated={holdover.pixelated ? "true" : undefined}
                style={ghostImgStyle}
              />
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
