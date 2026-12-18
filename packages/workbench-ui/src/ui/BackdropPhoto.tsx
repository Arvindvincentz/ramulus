import type { CSSProperties } from "react";
import { defaultBackdropOpacity, MAX_BACKDROP_BLUR, useWorkbenchCustomBackdropUrl } from "../state/ambient-backdrop.ts";
import { useUi } from "../state/ui-store.ts";

/** A single photo behind the chrome. Blur the image itself, never the scrolling content. */
export function BackdropPhoto({ native, preview = false }: { native: boolean; preview?: boolean }) {
  const url = useWorkbenchCustomBackdropUrl();
  const opacity = useUi((s) => s.prefs.backdropOpacity) ?? defaultBackdropOpacity(native);
  const blur = useUi((s) => s.prefs.backdropBlur);
  if (!url || !opacity) return null;
  const scale = preview ? 0.25 : 1;
  const style = {
    backgroundImage: `url(${url})`,
    opacity: opacity / 100,
    "--photo-blur": `${blur * scale}px`,
    "--photo-bleed": `${2 * MAX_BACKDROP_BLUR * scale}px`,
  } as CSSProperties;
  return <div className="rm-backdrop-img" style={style} aria-hidden="true" />;
}
