import { type PointerEvent, useEffect, useRef } from "react";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { MAX_VIEWER_ZOOM, type ZoomStep } from "./viewer-zoom.ts";
import "./viewer-zoom.css";

interface ViewerZoomProps {
  zoom: number;
  onStep(direction: ZoomStep): void;
  panning: boolean;
  onPanToggle(): void;
}

export function ViewerZoom({ zoom, onStep, panning, onPanToggle }: ViewerZoomProps) {
  const t = useT();
  const reset = t("browser.zoomReset");
  const pan = t("viewer.pan");
  return (
    <fieldset className="viewer-zoom" aria-label={t("viewer.zoom")} data-computer-swipe-lock="true">
      <button
        type="button"
        disabled={zoom <= 1}
        aria-label={t("browser.zoomOut")}
        data-tip={t("browser.zoomOut")}
        onClick={() => onStep(-1)}
      >
        <Icon name="minus" />
      </button>
      <button
        type="button"
        className="viewer-zoom-reset num"
        disabled={zoom === 1}
        aria-label={`${reset} · ${Math.round(zoom * 100)}%`}
        data-tip={reset}
        onClick={() => onStep(0)}
      >
        {Math.round(zoom * 100)}%
      </button>
      <button
        type="button"
        disabled={zoom >= MAX_VIEWER_ZOOM}
        aria-label={t("browser.zoomIn")}
        data-tip={t("browser.zoomIn")}
        onClick={() => onStep(1)}
      >
        <Icon name="plus" />
      </button>
      <button
        type="button"
        disabled={zoom <= 1}
        className="viewer-zoom-pan"
        aria-label={pan}
        data-tip={pan}
        aria-pressed={panning}
        onClick={onPanToggle}
      >
        <Icon name="pan" />
      </button>
    </fieldset>
  );
}

// Sibling of the remote input surface. A local pan must never trigger takeover, clicks or remote keys.
export function ViewerPanSurface({
  onPan,
  onExit,
}: {
  onPan(dx: number, dy: number, done: boolean): void;
  onExit(): void;
}) {
  const t = useT();
  const surface = useRef<HTMLDivElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const drag = useRef<{ id: number; x: number; y: number; width: number; height: number } | null>(null);
  useEffect(() => {
    if (document.activeElement instanceof HTMLElement && document.activeElement !== surface.current)
      returnFocus.current = document.activeElement;
    surface.current?.focus({ preventScroll: true });
  }, []);
  const finish = (event: PointerEvent<HTMLDivElement>) => {
    if (drag.current?.id !== event.pointerId) return;
    drag.current = null;
    onPan(0, 0, true);
  };
  return (
    <div
      ref={surface}
      role="application"
      aria-label={t("viewer.pan")}
      aria-keyshortcuts="Escape ArrowUp ArrowDown ArrowLeft ArrowRight"
      // biome-ignore lint/a11y/noNoninteractiveTabindex: local camera controls receive arrow keys and Escape
      tabIndex={0}
      className="viewer-pan-surface"
      data-gesture-lock="all"
      data-computer-swipe-lock="true"
      onPointerDown={(event) => {
        if (drag.current || event.button !== 0) return;
        const { width, height } = event.currentTarget.getBoundingClientRect();
        if (!width || !height) return;
        event.currentTarget.focus({ preventScroll: true });
        event.currentTarget.setPointerCapture?.(event.pointerId);
        drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY, width, height };
      }}
      onPointerMove={(event) => {
        const point = drag.current;
        if (!point || point.id !== event.pointerId) return;
        onPan((event.clientX - point.x) / point.width, (event.clientY - point.y) / point.height, false);
        point.x = event.clientX;
        point.y = event.clientY;
      }}
      onPointerUp={finish}
      onPointerCancel={finish}
      onLostPointerCapture={finish}
      onContextMenu={(event) => event.preventDefault()}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          onExit();
          returnFocus.current?.focus({ preventScroll: true });
        } else if (event.key === "ArrowLeft") onPan(0.1, 0, true);
        else if (event.key === "ArrowRight") onPan(-0.1, 0, true);
        else if (event.key === "ArrowUp") onPan(0, 0.1, true);
        else if (event.key === "ArrowDown") onPan(0, -0.1, true);
        else return;
        event.preventDefault();
        event.stopPropagation();
      }}
    />
  );
}
