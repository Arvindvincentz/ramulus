import { type CSSProperties, useState } from "react";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useResolvedTheme } from "../model/use-resolved-theme.ts";
import { useFormTier, useShell } from "../shell/context.ts";
import { useUi } from "../state/ui-store.ts";
import { resolveEffectiveGlass, resolveEffectiveStageGlass } from "../theme-chrome.ts";
import { BackdropPhoto } from "../ui/BackdropPhoto.tsx";

/** Size to both localized labels so a change of value or mode cannot move the control under the pointer. */
export function GlassLabel({ children, reserve }: { children: string; reserve: string }) {
  return (
    <span className="glass-label" data-reserve={reserve}>
      <span>{children}</span>
    </span>
  );
}

/**
 * Live interactive diorama inside Settings › Appearance › Display.
 * Mirrors the active palette, light/dark appearance, outer chrome translucency,
 * center stage translucency (follow or override), independent stage content scale,
 * and Tier-4 floating overlay legibility in real time without altering outer chrome size.
 */
export function DisplayAppearancePreview() {
  const api = useShell();
  const t = useT();
  const tier = useFormTier();
  const isMobileTier = tier === "mobile";
  const { appearance } = useResolvedTheme();
  const isDark = appearance === "dark";
  const hasNativeTl = Boolean(api.platform.window?.translucency);

  const glass = useUi((s) => s.prefs.glass);
  const darkGlass = useUi((s) => s.prefs.darkGlass);
  const stageGlass = useUi((s) => s.prefs.stageGlass);
  const darkStageGlass = useUi((s) => s.prefs.darkStageGlass);
  const backdrop = useUi((s) => s.prefs.backdrop);
  const zoom = useUi((s) => s.prefs.zoom);
  const stageScale = useUi((s) => s.prefs.stageScale);

  const [showOverlay, setShowOverlay] = useState(true);

  const effectiveGlass = resolveEffectiveGlass(glass, darkGlass, appearance);
  const stageOverride = isDark ? darkStageGlass : stageGlass;
  const effectiveStageGlass = resolveEffectiveStageGlass(glass, darkGlass, stageGlass, darkStageGlass, appearance);
  const isStageOverridden = stageOverride !== null;
  const showBackdrop = effectiveGlass > 0 || (!isMobileTier && effectiveStageGlass > 0);
  const glassKey = isMobileTier ? "set.appearance.previewGlass" : "set.appearance.previewChrome";

  const previewStyle = {
    "--dp-stage-scale": String(isMobileTier ? 1 : stageScale),
  } as CSSProperties;
  const deskPreset = showBackdrop
    ? hasNativeTl
      ? "native"
      : backdrop === "mica" && !api.platform.window?.setMica
        ? "none"
        : backdrop
    : "none";

  return (
    <div className="disp-prev-wrap" data-appearance={appearance} data-mobile={isMobileTier ? "true" : undefined}>
      <div className="disp-prev-head">
        <div className="disp-prev-badges" aria-live="polite">
          <span className="disp-prev-badge num">
            <GlassLabel reserve={t(glassKey, { pct: 100 })}>{t(glassKey, { pct: effectiveGlass })}</GlassLabel>
          </span>
          {!isMobileTier ? (
            <span className={`disp-prev-badge num${isStageOverridden ? " is-accent" : ""}`}>
              <GlassLabel reserve={t("set.appearance.previewStageCustom", { pct: 100 })}>
                {isStageOverridden
                  ? t("set.appearance.previewStageCustom", { pct: effectiveStageGlass })
                  : t("set.appearance.previewStageFollow", { pct: effectiveStageGlass })}
              </GlassLabel>
            </span>
          ) : null}
          {!isMobileTier ? (
            <span className={`disp-prev-badge num${stageScale !== 1 ? " is-accent" : ""}`}>
              {t("set.appearance.previewScale", {
                zoom: Math.round(zoom * 100),
                stage: Math.round(stageScale * 100),
              })}
            </span>
          ) : (
            <span className="disp-prev-badge num">
              {t("set.appearance.previewZoom", { zoom: Math.round(zoom * 100) })}
            </span>
          )}
        </div>
        <button
          type="button"
          className={`disp-prev-toggle${showOverlay ? " is-on" : ""}`}
          aria-pressed={showOverlay}
          onClick={() => setShowOverlay((v) => !v)}
        >
          <Icon name="panels" cls="xs" />
          <span>{t("set.appearance.previewOverlayToggle")}</span>
        </button>
      </div>

      <div
        className="disp-prev-desk"
        data-backdrop-preview={deskPreset}
        style={previewStyle}
        role="img"
        aria-label={t("set.appearance.previewAria")}
      >
        {backdrop === "custom" && showBackdrop ? <BackdropPhoto native={hasNativeTl} preview /> : null}
        {isMobileTier ? (
          <div className="disp-prev-phone" aria-hidden="true">
            <div className="disp-prev-phone-top">
              <span className="disp-prev-phone-orb" />
              <span className="disp-prev-phone-title">{t("set.appearance.previewTabActive")}</span>
              <span className="disp-prev-phone-cluster">
                <i />
                <i />
              </span>
            </div>
            <div className="disp-prev-phone-body">
              <div className="disp-prev-msg-user">{t("set.appearance.previewSampleUser")}</div>
              <div className="disp-prev-msg-agent">{t("set.appearance.previewSampleAgent")}</div>
              <div className="disp-prev-pop is-phone" style={{ visibility: showOverlay ? undefined : "hidden" }}>
                <span className="disp-prev-pop-row is-active">{t("set.appearance.previewMenuA")}</span>
                <span className="disp-prev-pop-row">{t("set.appearance.previewMenuB")}</span>
              </div>
            </div>
            <div className="disp-prev-bnav">
              <i className="is-on" />
              <i />
              <i className="is-plus" />
              <i />
              <i />
            </div>
          </div>
        ) : (
          <div className="disp-prev-win" aria-hidden="true">
            <div className="disp-prev-top">
              <span className="disp-prev-lights">
                <i className="is-r" />
                <i className="is-y" />
                <i className="is-g" />
              </span>
              <span className="disp-prev-crumb">Ramulus</span>
              <span className="disp-prev-crumb-sep">/</span>
              <span className="disp-prev-crumb-muted">{t("set.appearance.previewWorkspace")}</span>
            </div>
            <div className="disp-prev-sb">
              <span className="disp-prev-sb-search" />
              <span className="disp-prev-sb-row is-on">{t("set.appearance.previewTabActive")}</span>
              <span className="disp-prev-sb-row">{t("set.appearance.previewTabOther")}</span>
              <span className="disp-prev-sb-row" />
            </div>
            <div className="disp-prev-stage">
              <div className="disp-prev-pane">
                <div className="disp-prev-tabs">
                  <span className="disp-prev-tab">{t("set.appearance.previewTabOther")}</span>
                  <span className="disp-prev-tab is-on">{t("set.appearance.previewTabActive")}</span>
                </div>
                <div className="disp-prev-stream">
                  <div className="disp-prev-msg-user">{t("set.appearance.previewSampleUser")}</div>
                  <div className="disp-prev-msg-agent">{t("set.appearance.previewSampleAgent")}</div>
                </div>
                <div className="disp-prev-comp">
                  <span className="disp-prev-comp-ph">{t("set.appearance.previewComposerPh")}</span>
                  <span className="disp-prev-comp-send" />
                  {showOverlay ? (
                    <div className="disp-prev-pop">
                      <span className="disp-prev-pop-row is-active">{t("set.appearance.previewMenuA")}</span>
                      <span className="disp-prev-pop-row">{t("set.appearance.previewMenuB")}</span>
                      <span className="disp-prev-pop-row">{t("set.appearance.previewMenuC")}</span>
                    </div>
                  ) : null}
                </div>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
