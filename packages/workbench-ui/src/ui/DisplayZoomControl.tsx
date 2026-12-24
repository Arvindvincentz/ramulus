import { useState } from "react";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useShell } from "../shell/context.ts";
import { triggerHaptic } from "../shell/environment.ts";
import { DISPLAY_ZOOM_MAX, DISPLAY_ZOOM_MIN, stepDisplayZoom, useUi } from "../state/ui-store.ts";

export function DisplayZoomControl() {
  const api = useShell();
  const t = useT();
  const zoom = useUi((s) => s.prefs.zoom);
  const [draft, setDraft] = useState<string | null>(null);
  const percent = Math.round(zoom * 100);
  const reset = t("keys.zoomReset");

  function apply(level: number) {
    setDraft(null);
    if (level === api.ui.getState().prefs.zoom) return;
    api.ui.getState().set((s) => ({ prefs: { ...s.prefs, zoom: level } }));
    triggerHaptic(api.platform, api.ui, "selection");
  }

  function commit() {
    if (draft === null) return;
    const value = draft.normalize("NFKC").trim().replace(/%$/, "").trim();
    if (!/^\d+$/.test(value)) {
      setDraft(null);
      return;
    }
    apply(Math.max(DISPLAY_ZOOM_MIN, Math.min(DISPLAY_ZOOM_MAX, Number(value) / 100)));
  }

  return (
    <fieldset className="nstep pstep display-zoom" aria-label={t("appearance.zoom")}>
      <button
        type="button"
        className="nstep-b"
        aria-label={t("appearance.zoomOut")}
        disabled={zoom <= DISPLAY_ZOOM_MIN}
        onClick={() => apply(stepDisplayZoom(api.ui.getState().prefs.zoom, -1))}
      >
        <Icon name="minus" cls="sm" />
      </button>
      <label className="nstep-v">
        <input
          type="text"
          className="nstep-i"
          inputMode="numeric"
          enterKeyHint="done"
          autoComplete="off"
          aria-label={`${t("appearance.zoom")} (%)`}
          value={draft ?? String(percent)}
          onFocus={(event) => event.currentTarget.select()}
          onChange={(event) => setDraft(event.currentTarget.value)}
          onBlur={commit}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === "Enter") {
              event.preventDefault();
              event.stopPropagation();
              event.currentTarget.blur();
            }
            if (event.key === "Escape" && draft !== null) {
              event.stopPropagation();
              setDraft(null);
            }
          }}
        />
        <span className="nstep-u" aria-hidden="true">
          %
        </span>
      </label>
      <button
        type="button"
        className="nstep-b"
        aria-label={t("appearance.zoomIn")}
        disabled={zoom >= DISPLAY_ZOOM_MAX}
        onClick={() => apply(stepDisplayZoom(api.ui.getState().prefs.zoom, 1))}
      >
        <Icon name="plus" cls="sm" />
      </button>
      <button
        type="button"
        className="nstep-b"
        aria-label={reset}
        title={reset}
        disabled={zoom === 1}
        onClick={() => apply(1)}
      >
        <Icon name="reset" cls="sm" />
      </button>
    </fieldset>
  );
}
