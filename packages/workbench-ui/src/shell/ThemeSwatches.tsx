import { useState } from "react";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useResolvedTheme } from "../model/use-resolved-theme.ts";
import {
  CUSTOM_THEME_MAX_COUNT,
  createCustomThemeId,
  normalizeHex,
  PALETTE_SEED_ANCHORS,
  PALETTES,
  useUi,
} from "../state/ui-store.ts";
import { resolveThemeSelection, type ThemeTransitionPatch, transitionThemePrefs } from "../theme-transition.ts";
import { useShell } from "./context.ts";
import { triggerHaptic } from "./environment.ts";

export function ThemeSwatches({ mobile = false }: { mobile?: boolean }) {
  const api = useShell();
  const t = useT();
  const prefs = useUi((s) => s.prefs);
  const { appearance } = useResolvedTheme();
  const { palette, custom, selectPalette, selectCustom } = resolveThemeSelection(prefs, appearance);
  const [draft, setDraft] = useState<string | null>(null);
  const hex = draft?.trim() ?? "";
  const color = normalizeHex(hex.startsWith("#") ? hex : `#${hex}`);
  const initial = custom?.[appearance].accent ?? prefs.accentColor ?? PALETTE_SEED_ANCHORS[palette][appearance].accent;
  const label = t("set.appearance.accentCustom");
  const toggleLabel = draft === null ? label : t("common.cancel");
  const visible = prefs.customThemes.slice(0, 4);
  if (custom && !visible.includes(custom)) visible[visible.length - 1] = custom;

  function apply(patch: ThemeTransitionPatch, origin: HTMLElement) {
    triggerHaptic(api.platform, api.ui, "selection");
    setDraft(null);
    transitionThemePrefs(api.ui, patch, origin);
  }

  function save(origin: HTMLElement) {
    if (!color) return;
    const existing = prefs.customThemes.find((theme) =>
      [theme.light, theme.dark].every(
        (v) => v.base === color && v.accent === color && v.contrast === 50 && !v.overrides,
      ),
    );
    if (existing) return apply(selectCustom(existing.id), origin);
    if (prefs.customThemes.length >= CUSTOM_THEME_MAX_COUNT) {
      api.overlays.toast(t("set.appearance.customLimitReached", { max: CUSTOM_THEME_MAX_COUNT }), { kind: "info" });
      return;
    }
    // The theme engine adjusts the same seed for each appearance and maintains text contrast.
    const seed = { base: color, accent: color, contrast: 50 };
    const theme = {
      id: createCustomThemeId(),
      name: color.toUpperCase(),
      light: seed,
      dark: { ...seed },
      updatedAt: Date.now(),
    };
    apply({ customThemes: [theme, ...prefs.customThemes], ...selectCustom(theme.id) }, origin);
  }

  return (
    <div className={mobile ? "mob-pref-row mob-pref-stack" : "avm-theme-block"}>
      <div className={mobile ? "mob-pref-head" : "avm-sub-head"}>
        <span className={mobile ? "mob-pref-lbl" : "avm-sub-lbl"}>
          {mobile && <Icon name="palette" cls="xs" />}
          <span>{t("appearance.theme")}</span>
        </span>
        <span className={mobile ? "mob-pref-val ell" : "avm-sub-val ell"}>
          {custom?.name ?? t(`appearance.palette.${palette}`)}
        </span>
      </div>
      <div className={`dots ${mobile ? "mob-swatch-strip" : "avm-dots"}`}>
        {PALETTES.map((v) => (
          <button
            key={v}
            type="button"
            data-tv={v}
            aria-pressed={!custom && palette === v}
            data-tip={t(`appearance.palette.${v}`)}
            aria-label={t(`appearance.palette.${v}`)}
            onClick={(e) => apply(selectPalette(v), e.currentTarget)}
          />
        ))}
        <div className="theme-custom-dots">
          {visible.map((ct) => (
            <button
              key={ct.id}
              type="button"
              className="dot-custom"
              aria-pressed={custom?.id === ct.id}
              data-tip={ct.name}
              aria-label={ct.name}
              style={{ background: `linear-gradient(135deg, ${ct.light.base} 0 46%, ${ct.dark.accent} 46% 100%)` }}
              onClick={(e) => apply(selectCustom(ct.id), e.currentTarget)}
            />
          ))}
          <button
            type="button"
            className="dot-add"
            data-tip={toggleLabel}
            aria-label={toggleLabel}
            aria-expanded={draft !== null}
            onClick={() => setDraft(draft === null ? initial : null)}
          >
            <Icon name={draft === null ? "plus" : "x"} cls="xs" />
          </button>
        </div>
      </div>
      {draft !== null && (
        <form
          className="theme-color-form"
          aria-label={label}
          onSubmit={(e) => {
            e.preventDefault();
            save(e.currentTarget);
          }}
        >
          <label className="theme-color-pick" style={{ backgroundColor: color ?? initial }}>
            <input
              type="color"
              aria-label={label}
              value={color ?? initial}
              onChange={(e) => setDraft(e.currentTarget.value)}
            />
          </label>
          <input
            type="text"
            className="input sm"
            value={draft}
            placeholder="#RRGGBB"
            spellCheck={false}
            autoComplete="off"
            aria-label={t("set.appearance.hexAria", { label })}
            aria-invalid={!color}
            onFocus={(e) => e.currentTarget.select()}
            onChange={(e) => setDraft(e.currentTarget.value)}
          />
          <button type="submit" className="btn sm primary" disabled={!color}>
            {t("common.save")}
          </button>
        </form>
      )}
    </div>
  );
}
