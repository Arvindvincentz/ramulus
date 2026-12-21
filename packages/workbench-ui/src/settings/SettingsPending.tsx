import { useCallback, useEffect } from "react";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useSettingsClosing, useShell } from "../shell/context.ts";
import { SurfacePending } from "../ui/lazy-chunk.tsx";

/** Keep the first import dismissible while the navigation and its controls load. */
export function SettingsPending() {
  const { ui, overlays } = useShell();
  const t = useT();
  const closing = useSettingsClosing();
  const close = useCallback(() => ui.getState().set(() => ({ settings: null, settingsTarget: null })), [ui]);

  useEffect(() => {
    if (closing) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || overlays.hasOverlay()) return;
      event.preventDefault();
      close();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [close, closing, overlays]);

  if (closing) return null;
  return (
    <div className="set-veil">
      <button type="button" className="ibtn set-opening-close" aria-label={t("set.close")} onClick={close}>
        <Icon name="x" cls="sm" />
      </button>
      <div className="set-nav">
        <SurfacePending />
      </div>
    </div>
  );
}
