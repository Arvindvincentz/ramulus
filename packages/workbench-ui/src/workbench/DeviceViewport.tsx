import type { NativeDevice, NativeDeviceAction } from "@ramulus/core";
import {
  type CSSProperties,
  type PointerEvent,
  type ReactNode,
  type Ref,
  type RefObject,
  useCallback,
  useEffect,
  useEffectEvent,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useLocale, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { usePresence } from "../ui/use-presence.ts";
import { useSlidingThumb } from "../ui/use-sliding-thumb.ts";
import { captureDeviceMotion, imageTransform } from "./device-motion.ts";
import {
  boundView,
  fitScale,
  maxScale,
  type Point,
  type Size,
  screenPoint,
  type View,
  zoomAround,
} from "./device-viewport.ts";

export type DeviceTransition = { prepare: () => void; resize: () => void };

type Props = {
  ref: Ref<DeviceTransition>;
  device: NativeDevice;
  image: RefObject<HTMLImageElement | null>;
  url?: string | undefined;
  canInput: boolean;
  panOnly: boolean;
  busy: boolean;
  onReady: () => void;
  onError: () => void;
  perform: (action: NativeDeviceAction) => Promise<void>;
  navigation: ReactNode;
  actions: ReactNode;
  zoomOpen: boolean;
  toggleZoom: (open: boolean) => void;
};
type Gesture =
  | { kind: "input"; point: Point; rect: DOMRect; time: number; width: number; height: number }
  | { kind: "move"; origin: Point; view: View }
  | { kind: "pinch"; center: Point; distance: number; view: View };

type WheelBatch = { view: View; frame: number | null; rect: DOMRect | null };
function position(x: number, y: number, rect: DOMRect) {
  return { x: x - rect.left - rect.width / 2, y: y - rect.top - rect.height / 2 };
}

const zoomStep = 1.25;
const empty = { width: 0, height: 0 };
const center = { x: 0, y: 0 };
const midpoint = (a: Point, b: Point) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);

function InputModes({
  moving,
  canInput,
  select,
}: {
  moving: boolean;
  canInput: boolean;
  select: (pan: boolean) => void;
}) {
  const t = useT();
  const selected = moving ? "pan" : "control";
  const thumb = useSlidingThumb<HTMLDivElement>(selected);
  return (
    <div className="seg" ref={thumb.trackRef}>
      <span ref={thumb.thumbRef} className="rm-seg-thumb" aria-hidden="true" />
      {(["control", "pan"] as const).map((mode) => {
        const pan = mode === "pan";
        const label = t(`mobileTools.${mode}`);
        return (
          <button
            type="button"
            key={mode}
            ref={thumb.setItemRef(mode)}
            aria-label={label}
            data-tip={label}
            aria-pressed={selected === mode}
            disabled={!canInput && !pan}
            onClick={() => select(pan)}
          >
            <Icon name={pan ? "hand" : "cursor"} />
          </button>
        );
      })}
    </div>
  );
}

function ZoomPresets({
  selected,
  fit,
  actual,
}: {
  selected: "actual" | "fit" | null;
  fit: () => void;
  actual: () => void;
}) {
  const t = useT();
  const thumb = useSlidingThumb<HTMLDivElement>(selected);
  return (
    <div className="seg" ref={thumb.trackRef}>
      <span ref={thumb.thumbRef} className="rm-seg-thumb" aria-hidden="true" />
      <button type="button" ref={thumb.setItemRef("fit")} aria-pressed={selected === "fit"} onClick={fit}>
        {t("preview.fit")}
      </button>
      <button
        type="button"
        ref={thumb.setItemRef("actual")}
        aria-pressed={selected === "actual"}
        aria-label={t("media.lightbox.actualSize")}
        data-tip={t("media.lightbox.actualSize")}
        onClick={actual}
      >
        1:1
      </button>
    </div>
  );
}

export function DeviceViewport({
  ref,
  device,
  image,
  url,
  canInput,
  panOnly,
  busy,
  onReady,
  onError,
  perform,
  navigation,
  actions,
  zoomOpen,
  toggleZoom,
}: Props) {
  const t = useT(),
    locale = useLocale();
  const canvas = useRef<HTMLDivElement>(null);
  const pending = useRef<ReturnType<typeof captureDeviceMotion>>(undefined);
  const animations = useRef<Animation[]>([]);
  const zoomButton = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLFieldSetElement>(null);
  const popupId = useId();
  const focusSlider = useRef(false);
  const [viewport, setViewport] = useState<Size>(empty);
  const [frame, setFrame] = useState<Size>(empty);
  const [custom, setCustom] = useState<View | null>(null);
  const [hand, setHand] = useState(false);
  const [touch, setTouch] = useState<{ from: Point; to: Point; end: boolean } | null>(null);
  const gesture = useRef<Gesture | null>(null);
  const fingers = useRef(new Map<number, Point>());
  const pointerBounds = useRef<DOMRect | null>(null);
  const wheel = useRef<WheelBatch | null>(null);
  const fit = fitScale(viewport, frame);
  const view = useMemo(
    () => boundView(viewport, frame, custom ?? { ...center, scale: fit }),
    [viewport, frame, custom, fit],
  );
  const zoomed = view.scale > fit;
  // Waiting for a frame briefly blocks input without switching the user's tool.
  const moving = zoomed && (hand || panOnly);
  // A small frame may fit at 100%. Keep an explicit 1:1 choice across resizes.
  const actual = custom?.scale === 1;
  const sized = !!(frame.width && viewport.width);
  const width = frame.width * view.scale;
  const scale = view.scale / fit;
  const zoomPanel = usePresence(zoomOpen);
  const panTools = usePresence(zoomed);
  const formatter = useMemo(() => new Intl.NumberFormat(locale, { style: "percent" }), [locale]);
  const percent = zoomPanel.mounted ? formatter.format(view.scale) : undefined;

  const cancelWheel = useCallback(() => {
    if (wheel.current?.frame != null) cancelAnimationFrame(wheel.current.frame);
    wheel.current = null;
  }, []);
  const cancel = useCallback(() => {
    cancelWheel();
    pending.current = undefined;
    for (const animation of animations.current) animation.cancel();
    animations.current = [];
    fingers.current.clear();
    gesture.current = null;
    setTouch(null);
  }, [cancelWheel]);
  function prepare() {
    const play = captureDeviceMotion(image.current, zoomButton.current);
    cancel();
    pending.current = play;
  }
  // Popover promotion changes the canvas before ResizeObserver is delivered.
  // Fit synchronously so that even the first paint uses the new dimensions.
  useImperativeHandle(ref, () => ({
    prepare,
    resize() {
      const rect = canvas.current?.getBoundingClientRect();
      if (rect?.width && rect.height) setViewport({ width: rect.width, height: rect.height });
    },
  }));
  useLayoutEffect(() => {
    const play = pending.current;
    if (!play) return;
    pending.current = undefined;
    animations.current = play(view, scale);
  }, [view, scale]);
  const resize = useEffectEvent(({ width, height }: Size) => {
    if (width === viewport.width && height === viewport.height) return;
    cancel();
    if (width && height) setViewport({ width, height });
  });
  useLayoutEffect(() => {
    const node = canvas.current;
    if (!node) return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) resize(entry.contentRect);
    });
    observer.observe(node);
    return () => {
      observer.disconnect();
      for (const animation of animations.current) animation.cancel();
    };
  }, []);
  useLayoutEffect(() => {
    if (!canInput && gesture.current?.kind === "input") cancel();
  }, [canInput, cancel]);
  useEffect(() => {
    if (!touch?.end) return;
    const timer = setTimeout(() => setTouch(null), 420);
    return () => clearTimeout(timer);
  }, [touch]);
  useLayoutEffect(() => {
    if (zoomOpen && focusSlider.current) popup.current?.querySelector("input")?.focus({ preventScroll: true });
    focusSlider.current = false;
  }, [zoomOpen]);
  useEffect(() => {
    if (!zoomOpen) return;
    const outside = (e: globalThis.PointerEvent) => {
      const node = e.target as Node;
      if (!popup.current?.contains(node) && !zoomButton.current?.contains(node)) {
        // Dismissing the slider over an app must not also tap that app.
        if (canvas.current?.contains(node)) e.stopPropagation();
        toggleZoom(false);
      }
    };
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      toggleZoom(false);
      zoomButton.current?.focus();
    };
    document.addEventListener("pointerdown", outside, true);
    window.addEventListener("keydown", key, true);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      window.removeEventListener("keydown", key, true);
    };
  }, [zoomOpen, toggleZoom]);

  function update(next: View) {
    const bounded = boundView(viewport, frame, next);
    setCustom((previous) => {
      if (bounded.scale <= fit) return null;
      if (previous?.scale === bounded.scale && previous.x === bounded.x && previous.y === bounded.y) return previous;
      return bounded;
    });
    if (bounded.scale <= fit) setHand(false);
  }
  function zoom(scale: number | "actual", animate = true) {
    const next = scale === "actual" ? 1 : Math.max(fit, Math.min(maxScale, scale));
    if (animate && next !== view.scale) prepare();
    else cancel();
    if (scale === "actual" && fit === 1) {
      setCustom({ ...center, scale: 1 });
      setHand(false);
    } else update(zoomAround(view, next, center));
  }

  // Fold every delta in order, including changes of anchor within a paint.
  // Keep the latest target even when React hasn't committed the preceding frame.
  const onWheel = useEffectEvent((e: WheelEvent) => {
    const node = canvas.current;
    const pinch = e.ctrlKey || e.metaKey;
    const current = wheel.current?.view ?? view;
    if (!node || (!pinch && current.scale <= fit)) return;
    e.preventDefault();
    if (!wheel.current) {
      cancel();
      wheel.current = { view: current, frame: null, rect: null };
    }
    const batch = wheel.current;
    if (pinch) {
      batch.rect ??= node.getBoundingClientRect();
      const anchor = position(e.clientX, e.clientY, batch.rect);
      const scale = Math.max(fit, Math.min(maxScale, current.scale * Math.exp(-e.deltaY * 0.008)));
      batch.view = boundView(viewport, frame, zoomAround(current, scale, anchor));
    } else {
      batch.view = boundView(viewport, frame, { ...current, x: current.x - e.deltaX, y: current.y - e.deltaY });
    }
    if (batch.frame !== null) return;
    batch.frame = requestAnimationFrame(() => {
      batch.frame = null;
      batch.rect = null;
      update(batch.view);
    });
  });
  useEffect(() => {
    const node = canvas.current;
    if (!node || !sized) return;
    const listen = (e: WheelEvent) => onWheel(e);
    node.addEventListener("wheel", listen, { passive: false });
    return () => {
      node.removeEventListener("wheel", listen);
      cancelWheel();
    };
  }, [sized, cancelWheel]);

  function press(e: PointerEvent<HTMLImageElement>) {
    if (e.button !== 0 || (!e.isPrimary && fingers.current.size === 0)) return;
    // Do not send a tap against a target moving under the pointer.
    if (animations.current.some((a) => a.playState === "running")) return;
    const node = e.currentTarget;
    const rect = node.getBoundingClientRect();
    const point = screenPoint(node, e.clientX, e.clientY, rect);
    const bounds = canvas.current?.getBoundingClientRect();
    if (!point || !bounds) return;
    cancelWheel();
    pointerBounds.current = bounds;
    node.setPointerCapture(e.pointerId);
    const origin = position(e.clientX, e.clientY, bounds);
    const map = fingers.current;
    map.set(e.pointerId, origin);
    const [a, b] = map.values();
    if (a && b) {
      setTouch(null);
      gesture.current = { kind: "pinch", center: midpoint(a, b), distance: Math.max(1, distance(a, b)), view };
    } else if (moving) gesture.current = { kind: "move", origin, view };
    else if (canInput) {
      gesture.current = {
        kind: "input",
        point,
        time: e.timeStamp,
        width: node.naturalWidth,
        height: node.naturalHeight,
        rect,
      };
      setTouch({ from: origin, to: origin, end: false });
    }
  }
  function move(e: PointerEvent<HTMLImageElement>) {
    const g = gesture.current;
    const map = fingers.current;
    if (!g || !map.has(e.pointerId) || !pointerBounds.current) return;
    const p = position(e.clientX, e.clientY, pointerBounds.current);
    map.set(e.pointerId, p);
    if (g.kind === "pinch") {
      const [a, b] = map.values();
      if (!a || !b) return;
      const next = Math.max(fit, Math.min(maxScale, (g.view.scale * distance(a, b)) / g.distance));
      update(zoomAround(g.view, next, g.center, midpoint(a, b)));
    } else if (g.kind === "move") update({ ...g.view, x: g.view.x + p.x - g.origin.x, y: g.view.y + p.y - g.origin.y });
    else setTouch((prev) => prev && { ...prev, to: p });
  }
  function release(e: PointerEvent<HTMLImageElement>) {
    if (!fingers.current.delete(e.pointerId)) return;
    const g = gesture.current;
    gesture.current = null;
    // A second finger always cancels device input until all contacts lift.
    if (!g || g.kind !== "input" || !pointerBounds.current) return;
    const node = e.currentTarget,
      rect = node.getBoundingClientRect();
    const end = screenPoint(node, e.clientX, e.clientY, rect);
    if (
      !end ||
      !canInput ||
      node.naturalWidth !== g.width ||
      node.naturalHeight !== g.height ||
      rect.width !== g.rect.width ||
      rect.height !== g.rect.height ||
      rect.left !== g.rect.left ||
      rect.top !== g.rect.top
    ) {
      cancel();
      return;
    }
    const to = position(e.clientX, e.clientY, pointerBounds.current);
    setTouch((prev) => prev && { ...prev, to, end: true });
    const duration = Math.max(80, Math.min(1500, Math.round(e.timeStamp - g.time)));
    const origin = {
      id: device.id,
      ...g.point,
      ...(device.kind === "android" ? {} : { frame: { width: g.width, height: g.height } }),
    };
    const drift = Math.hypot(
      ((end.x - g.point.x) * rect.width) / g.width,
      ((end.y - g.point.y) * rect.height) / g.height,
    );
    if (drift < 5 && duration < 500) void perform({ kind: "tap", ...origin });
    else void perform({ kind: "swipe", ...origin, endX: end.x, endY: end.y, duration });
  }
  return (
    <div
      className="device-studio"
      data-portrait={frame.height > frame.width}
      style={{ "--fit-width": `${frame.width * fit}px`, "--zoom-step": zoomStep } as CSSProperties}
    >
      <div className="device-canvas" ref={canvas} aria-busy={busy} data-zoomed={zoomed}>
        {url ? (
          <img
            ref={image}
            src={url}
            draggable={false}
            alt={device.name}
            style={
              sized
                ? {
                    width: frame.width * fit,
                    height: frame.height * fit,
                    transform: imageTransform(view, scale),
                  }
                : undefined
            }
            data-input={canInput && !moving}
            data-move={moving}
            onLoad={({ currentTarget: node }) => {
              if (node.naturalWidth !== frame.width || node.naturalHeight !== frame.height) {
                cancel();
                setCustom(null);
                setHand(false);
                setFrame({ width: node.naturalWidth, height: node.naturalHeight });
              }
              onReady();
            }}
            onPointerDown={press}
            onPointerMove={move}
            onPointerUp={release}
            onPointerCancel={cancel}
            onLostPointerCapture={(e) => {
              if (fingers.current.has(e.pointerId)) cancel();
            }}
            onError={onError}
            onContextMenu={(e) => e.preventDefault()}
          />
        ) : (
          <span className="spin" role="status" />
        )}
        {touch && (
          <div className="device-trace" aria-hidden="true" data-end={touch.end}>
            <span
              style={{
                left: touch.from.x,
                top: touch.from.y,
                width: distance(touch.from, touch.to),
                transform: `rotate(${Math.atan2(touch.to.y - touch.from.y, touch.to.x - touch.from.x)}rad)`,
              }}
            />
            <i style={{ left: touch.to.x, top: touch.to.y }} />
          </div>
        )}
        {busy && (
          <span className="device-sending" role="status" aria-label={t("mobileTools.sending")}>
            <span className="spin" />
          </span>
        )}
      </div>
      <fieldset
        className="device-controls"
        style={{ "--picture-width": `${width}px` } as CSSProperties}
        aria-label={t("mobileTools.controls")}
      >
        {navigation}
        <button
          ref={zoomButton}
          type="button"
          className="ibtn"
          data-tip={t("mobileTools.zoom")}
          aria-label={t("mobileTools.zoom")}
          aria-expanded={zoomOpen}
          aria-controls={zoomOpen ? popupId : undefined}
          disabled={!url}
          onClick={(event) => {
            focusSlider.current = !zoomOpen && event.detail === 0;
            toggleZoom(!zoomOpen);
          }}
        >
          <Icon name="zoom" />
        </button>
        {actions}
      </fieldset>
      {panTools.mounted && (
        <div className="device-pan" inert={!zoomed} aria-hidden={!zoomed || undefined}>
          <InputModes
            moving={moving}
            canInput={canInput}
            select={(pan) => {
              cancel();
              setHand(pan);
            }}
          />
          <button
            type="button"
            className="ibtn"
            aria-label={t("media.lightbox.fit")}
            data-tip={t("media.lightbox.fit")}
            onClick={() => {
              zoomButton.current?.focus({ preventScroll: true });
              zoom(fit);
            }}
          >
            <Icon name="reset" />
          </button>
        </div>
      )}
      {zoomPanel.mounted && (
        <fieldset
          className="device-zoom"
          id={popupId}
          inert={!zoomOpen}
          aria-hidden={!zoomOpen || undefined}
          ref={popup}
          aria-label={t("mobileTools.zoom")}
        >
          <div>
            <button
              type="button"
              className="ibtn"
              disabled={!zoomed}
              aria-label={t("preview.zoomOut")}
              onClick={() => zoom(view.scale / zoomStep)}
            >
              <Icon name="minus" />
            </button>
            <span className="sl" style={{ "--r": (view.scale - fit) / (maxScale - fit) } as CSSProperties}>
              <span className="sl-ctl">
                <input
                  type="range"
                  className="slider"
                  aria-label={t("mobileTools.zoom")}
                  min={fit}
                  max={maxScale}
                  step="any"
                  value={view.scale}
                  aria-valuetext={percent}
                  onChange={(e) => zoom(e.target.valueAsNumber, false)}
                />
              </span>
            </span>
            <button
              type="button"
              className="ibtn"
              disabled={view.scale >= maxScale}
              aria-label={t("preview.zoomIn")}
              onClick={() => zoom(view.scale * zoomStep)}
            >
              <Icon name="plus" />
            </button>
          </div>
          <div>
            <ZoomPresets
              selected={actual ? "actual" : zoomed ? null : "fit"}
              fit={() => zoom(fit)}
              actual={() => zoom("actual")}
            />
            <output data-custom={zoomed && !actual}>{percent}</output>
          </div>
        </fieldset>
      )}
    </div>
  );
}
