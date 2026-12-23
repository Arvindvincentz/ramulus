import { type CSSProperties, useEffect, useRef, useState } from "react";
import { isShellResizing, subscribeShellResizing } from "../shell/resize-phase.ts";
import {
  defaultBackdropOpacity,
  loadWorkbenchCustomBackdrop,
  MAX_BACKDROP_BLUR,
  useWorkbenchCustomBackdropUrl,
} from "../state/ambient-backdrop.ts";
import { canCachePhotoBlur } from "../state/backdrop-image.ts";
import { useUi } from "../state/ui-store.ts";

/** A single photo behind the chrome. Blur the image itself, never the scrolling content. */
export function BackdropPhoto({
  native,
  preview = false,
  cacheBlur = false,
}: {
  native: boolean;
  preview?: boolean;
  cacheBlur?: boolean;
}) {
  const opacity = useUi((s) => s.prefs.backdropOpacity) ?? defaultBackdropOpacity(native);
  if (!opacity) return null;
  return <VisiblePhoto opacity={opacity} preview={preview} cacheBlur={cacheBlur} />;
}

function VisiblePhoto({ opacity, preview, cacheBlur }: { opacity: number; preview: boolean; cacheBlur: boolean }) {
  const url = useWorkbenchCustomBackdropUrl();
  const blur = useUi((s) => s.prefs.backdropBlur);
  const [uncachedUrl, setUncachedUrl] = useState<string>();
  if (!url) return null;
  const scale = preview ? 0.25 : 1;
  const cached = cacheBlur && blur >= 8 && uncachedUrl !== url;
  const style = {
    backgroundImage: cached ? undefined : `url(${url})`,
    opacity: opacity / 100,
    "--photo-blur": `${blur * scale}px`,
    "--photo-bleed": `${2 * MAX_BACKDROP_BLUR * scale}px`,
  } as CSSProperties;
  return (
    <div
      className="rm-backdrop-img"
      style={style}
      aria-hidden="true"
      data-unfiltered={cached || (cacheBlur && blur === 0) || undefined}
    >
      {cached && <BlurredPhoto key={url} url={url} blur={blur} onFailure={setUncachedUrl} />}
    </div>
  );
}

// A blurred wallpaper has no detail at device-pixel resolution. Sample at
// least four pixels per blur radius, then let the compositor scale the
// cached result through a resize. Never sample the Workbench itself.
export function photoRaster(width: number, height: number, blur: number) {
  const scale = Math.max(0.25, Math.min(1, 4 / blur));
  return { width: Math.ceil(width * scale), height: Math.ceil(height * scale), blur: blur * scale };
}

function BlurredPhoto({ url, blur, onFailure }: { url: string; blur: number; onFailure: (url: string) => void }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const redraw = useRef<(() => void) | null>(null);
  const currentBlur = useRef(blur);
  useEffect(() => {
    const canvas = ref.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx || !("filter" in ctx) || typeof ResizeObserver === "undefined") {
      onFailure(url);
      return;
    }
    const image = new Image();
    let disposed = false;
    let lastWidth = 0;
    let lastHeight = 0;
    let lastRadius = 0;
    const draw = () => {
      if (disposed || !image.naturalWidth || isShellResizing()) return;
      const { width, height, blur: radius } = photoRaster(canvas.clientWidth, canvas.clientHeight, currentBlur.current);
      if (!width || !height || (width === lastWidth && height === lastHeight && radius === lastRadius)) return;
      const cover = Math.max(width / image.naturalWidth, height / image.naturalHeight);
      const w = width / cover;
      const h = height / cover;
      try {
        if (lastWidth !== width) canvas.width = width;
        if (lastHeight !== height) canvas.height = height;
        lastWidth = width;
        lastHeight = height;
        lastRadius = radius;
        ctx.clearRect(0, 0, width, height);
        ctx.filter = `blur(${radius}px)`;
        ctx.drawImage(image, (image.naturalWidth - w) / 2, (image.naturalHeight - h) / 2, w, h, 0, 0, width, height);
      } catch {
        onFailure(url);
      }
    };
    const observer = new ResizeObserver(draw);
    const unsubscribe = subscribeShellResizing((active) => {
      if (!active) draw();
    });
    image.onload = () => {
      if (disposed) return;
      redraw.current = draw;
      draw();
      observer.observe(canvas);
    };
    image.onerror = () => onFailure(url);
    void loadWorkbenchCustomBackdrop()
      .then(canCachePhotoBlur)
      .catch(() => false)
      .then((still) => {
        if (disposed) return;
        if (still) image.src = url;
        else onFailure(url);
      });
    return () => {
      disposed = true;
      redraw.current = null;
      image.onload = null;
      image.onerror = null;
      observer.disconnect();
      unsubscribe();
    };
  }, [url, onFailure]);
  useEffect(() => {
    currentBlur.current = blur;
    redraw.current?.();
  }, [blur]);
  return <canvas ref={ref} />;
}
