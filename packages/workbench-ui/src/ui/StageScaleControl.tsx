import { useState } from "react";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useShell } from "../shell/context.ts";
import { triggerHaptic } from "../shell/environment.ts";
import { STAGE_SCALE_DEFAULT, STAGE_SCALE_MAX, STAGE_SCALE_MIN, stepStageScale, useUi } from "../state/ui-store.ts";

export function StageScaleControl() {
  const api = useShell();
  const t = useT();
  const stageScale = useUi((s) => s.prefs.stageScale);
  const [draft, setDraft] = useState<string | null>(null);
  const percent = Math.round(stageScale * 100);
  const resetLabel = t("appearance.stageScaleReset");

  function apply(level: number) {
    setDraft(null);
    const rounded = Math.round(level * 100) / 100;
    if (rounded === api.ui.getState().prefs.stageScale) return;
    api.ui.getState().set((s) => ({ prefs: { ...s.prefs, stageScale: rounded } }));
    triggerHaptic(api.platform, api.ui, "selection");
  }

  function commit() {
    if (draft === null) return;
    const value = draft.normalize("NFKC").trim().replace(/%$/, "").trim();
    if (!/^\d+$/.test(value)) {
      setDraft(null);
      return;
    }
    apply(Math.max(STAGE_SCALE_MIN, Math.min(STAGE_SCALE_MAX, Number(value) / 100)));
  }

  return (
    <fieldset className="nstep pstep display-zoom stage-scale-ctl" aria-label={t("appearance.stageScale")}>
      <button
        type="button"
        className="nstep-b"
        aria-label={t("appearance.stageScaleOut")}
        disabled={stageScale <= STAGE_SCALE_MIN}
        onClick={() => apply(stepStageScale(api.ui.getState().prefs.stageScale, -1))}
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
          aria-label={`${t("appearance.stageScale")} (%)`}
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
        aria-label={t("appearance.stageScaleIn")}
        disabled={stageScale >= STAGE_SCALE_MAX}
        onClick={() => apply(stepStageScale(api.ui.getState().prefs.stageScale, 1))}
      >
        <Icon name="plus" cls="sm" />
      </button>
      <button
        type="button"
        className="nstep-b"
        aria-label={resetLabel}
        title={resetLabel}
        disabled={stageScale === STAGE_SCALE_DEFAULT}
        onClick={() => apply(STAGE_SCALE_DEFAULT)}
      >
        <Icon name="reset" cls="sm" />
      </button>
    </fieldset>
  );
}
