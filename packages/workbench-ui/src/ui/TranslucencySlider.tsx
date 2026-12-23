import { useT } from "../i18n.tsx";
import { useResolvedTheme } from "../model/use-resolved-theme.ts";
import { useShell } from "../shell/context.ts";
import { useUi } from "../state/ui-store.ts";
import { glassPreset } from "../theme-chrome.ts";
import { RangeSlider } from "./RangeSlider.tsx";

export function TranslucencySlider({ label, onChange }: { label?: string; onChange?: () => void }) {
  const t = useT();
  const { ui, platform } = useShell();
  const { appearance } = useResolvedTheme();
  const isDark = appearance === "dark";
  const value = useUi((s) => (isDark ? s.prefs.darkGlass : s.prefs.glass));
  const defaultValue = glassPreset(
    platform.kind === "desktop" && platform.window?.translucency ? "soft" : "solid",
    isDark,
  ).frame;
  return (
    <RangeSlider
      label={label ?? t("appearance.glass")}
      value={value}
      min={0}
      max={100}
      step={5}
      defaultValue={defaultValue}
      unit="%"
      onChange={(next) => {
        ui.getState().set((s) => ({
          prefs: isDark ? { ...s.prefs, darkGlass: next } : { ...s.prefs, glass: next },
        }));
        onChange?.();
      }}
    />
  );
}
