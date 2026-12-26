import { useT } from "../i18n.tsx";
import { useResolvedTheme } from "../model/use-resolved-theme.ts";
import { useShell } from "../shell/context.ts";
import { useUi } from "../state/ui-store.ts";
import { resolveEffectiveStageGlass, resolveFollowedStageGlass } from "../theme-chrome.ts";
import { RangeSlider } from "./RangeSlider.tsx";

export function StageTranslucencySlider({ label }: { label?: string }) {
  const t = useT();
  const { ui } = useShell();
  const { appearance } = useResolvedTheme();
  const isDark = appearance === "dark";
  const glass = useUi((s) => s.prefs.glass);
  const darkGlass = useUi((s) => s.prefs.darkGlass);
  const stageGlass = useUi((s) => s.prefs.stageGlass);
  const darkStageGlass = useUi((s) => s.prefs.darkStageGlass);

  const followed = resolveFollowedStageGlass(glass, darkGlass, appearance);
  const value = resolveEffectiveStageGlass(glass, darkGlass, stageGlass, darkStageGlass, appearance);

  return (
    <RangeSlider
      deferWhileDragging
      label={label ?? t("appearance.stageGlass")}
      value={value}
      min={0}
      max={100}
      step={5}
      defaultValue={followed}
      unit="%"
      onChange={(next) => {
        ui.getState().set((s) => ({
          prefs: isDark ? { ...s.prefs, darkStageGlass: next } : { ...s.prefs, stageGlass: next },
        }));
      }}
    />
  );
}
