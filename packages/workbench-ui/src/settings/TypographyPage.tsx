import "./typography.css";
// Settings › Typography Studio: comprehensive control center for 4-role font families,
// curated presets, live multi-scene preview, global scale & sizes, line heights, ligatures,
// rendering smoothing, interface density and reading measure.
import type { MessageKey } from "@ramulus/i18n";
import { type CSSProperties, useEffect, useId, useMemo, useState } from "react";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useShell } from "../shell/context.ts";
import { triggerHaptic, useDeviceEnvironment } from "../shell/environment.ts";
import { preloadAllBundledFonts } from "../state/font-loader.ts";
import { probeFontInstalled } from "../state/local-fonts.ts";
import {
  applyTypographyPresetToPrefs,
  type CodeFontPreset,
  defaultEditorPrefs,
  defaultPrefs,
  defaultTerminalPrefs,
  defaultTypographyPrefs,
  detectTypographyPreset,
  type FontSmoothing,
  isTypographyCustomized,
  type ProseFontPreset,
  READING_WIDTH_VALUE,
  type ReadingWidth,
  resolveCodeFontStack,
  resolveProseFontStack,
  resolveTerminalFontStack,
  resolveUiFontStack,
  TEXT_SCALE_FACTOR,
  TEXT_SCALES,
  type TerminalFontPreset,
  type TextScale,
  TYPOGRAPHY_PRESETS,
  type TypographyPrefs,
  type TypographyPresetId,
  type UiDensity,
  type UiFontPreset,
  useUi,
} from "../state/ui-store.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { RangeSlider } from "../ui/RangeSlider.tsx";
import { PageHead, Row, Seg, SetSection, useSavedFlash } from "./controls.tsx";
import { FontPickerSheet, type FontRoleId, fontLabelKeyForPreset } from "./FontPickerSheet.tsx";

type StudioTab = "prose" | "code" | "terminal";
type StudioSurface = "auto" | "light" | "dark";

function TypographyStudioPreview({
  typography,
  editorFontSize,
  editorLineHeight,
  terminalFontSize,
  terminalLineHeight,
  textScale,
}: {
  typography: TypographyPrefs;
  editorFontSize: number;
  editorLineHeight: number;
  terminalFontSize: number;
  terminalLineHeight: number;
  textScale: TextScale;
}) {
  const t = useT();
  const [tab, setTab] = useState<StudioTab>("prose");
  const [surface, setSurface] = useState<StudioSurface>("auto");

  const uiStack = useMemo(() => resolveUiFontStack(typography), [typography]);
  const proseStack = useMemo(() => resolveProseFontStack(typography), [typography]);
  const codeStack = useMemo(() => resolveCodeFontStack(typography), [typography]);
  const terminalStack = useMemo(() => resolveTerminalFontStack(typography), [typography]);
  const scale = TEXT_SCALE_FACTOR[textScale] ?? 1;

  const densityLabel =
    typography.density === "compact"
      ? t("set.appearance.densityCompact")
      : typography.density === "comfortable"
        ? t("set.appearance.densityComfortable")
        : t("set.appearance.densityStandard");
  const widthText = READING_WIDTH_VALUE[typography.readingWidth];
  const ligatureStyle: CSSProperties = typography.codeLigatures
    ? { fontVariantLigatures: "contextual common-ligatures" }
    : { fontVariantLigatures: "none", fontFeatureSettings: '"liga" 0, "calt" 0' };

  return (
    <section
      className="typo-studio"
      data-studio-surface={surface}
      data-density-preview={typography.density}
      aria-label={t("set.typo.studioLabel")}
    >
      <div className="typo-studio-bar">
        <fieldset className="seg typo-studio-tabs" aria-label={t("set.typo.studioLabel")}>
          <button type="button" aria-pressed={tab === "prose"} onClick={() => setTab("prose")}>
            <Icon name="article" cls="xs" />
            <span>{t("set.typo.studioTabProse")}</span>
          </button>
          <button type="button" aria-pressed={tab === "code"} onClick={() => setTab("code")}>
            <Icon name="code" cls="xs" />
            <span>{t("set.typo.studioTabCode")}</span>
          </button>
          <button type="button" aria-pressed={tab === "terminal"} onClick={() => setTab("terminal")}>
            <Icon name="term" cls="xs" />
            <span>{t("set.typo.studioTabTerminal")}</span>
          </button>
        </fieldset>

        <div className="typo-studio-right">
          <span className="typo-studio-spec num">
            {typography.proseSize}px · {typography.proseLineHeight.toFixed(2)} · {Math.round(scale * 100)}%
          </span>
          <fieldset className="seg typo-surface-seg" aria-label={t("appearance.mode")}>
            <button type="button" aria-pressed={surface === "auto"} onClick={() => setSurface("auto")}>
              {t("set.typo.studioSurfaceAuto")}
            </button>
            <button type="button" aria-pressed={surface === "light"} onClick={() => setSurface("light")}>
              {t("set.typo.studioSurfaceLight")}
            </button>
            <button type="button" aria-pressed={surface === "dark"} onClick={() => setSurface("dark")}>
              {t("set.typo.studioSurfaceDark")}
            </button>
          </fieldset>
        </div>
      </div>

      <div className="typo-studio-stage" style={{ fontFamily: uiStack } as CSSProperties}>
        {tab === "prose" ? (
          <div className="typo-studio-prose-measure" data-width-preview={typography.readingWidth}>
            <h2
              className="typo-studio-h2"
              style={{
                fontFamily: proseStack,
                fontSize: `${Math.round(typography.proseSize * scale * 1.24 * 10) / 10}px`,
              }}
            >
              {t("set.typo.studioSampleHeading")}
            </h2>
            <p
              className="typo-studio-p"
              style={{
                fontFamily: proseStack,
                fontSize: `${Math.round(typography.proseSize * scale * 10) / 10}px`,
                lineHeight: typography.proseLineHeight,
              }}
            >
              {(() => {
                const [before = "", after = ""] = t("set.typo.studioSampleBody", { code: "\u0000" }).split("\u0000");
                return (
                  <>
                    {before}
                    <code className="typo-studio-inline-code" style={{ fontFamily: codeStack, ...ligatureStyle }}>
                      --prose-size: {typography.proseSize}px
                    </code>
                    {after}
                  </>
                );
              })()}
            </p>
            <pre
              className="typo-studio-code"
              style={{
                fontFamily: codeStack,
                fontSize: `${Math.round(typography.monoSize * scale * 10) / 10}px`,
                ...ligatureStyle,
              }}
            >
              <code>
                <span className="et-tok-kw">export const</span> resolveScale = (n:{" "}
                <span className="et-tok-type">number</span>) =&gt; n !== <span className="et-tok-num">0</span>{" "}
                &amp;&amp; n &gt;= <span className="et-tok-num">1</span>;{"\n"}
                <span className="typo-tok-cmt">{t("set.typo.studioSampleComment")}</span>
              </code>
            </pre>
            <div className="typo-studio-meta-bar">
              <span>
                {t("set.typo.studioSampleTableA")}: <b className="num">{widthText}</b>
              </span>
              <span>
                {t("set.typo.studioSampleTableB")}: <b>{typography.codeLigatures ? "=> !== ===" : "off"}</b>
              </span>
              <span>
                {t("set.appearance.density")}: <b>{densityLabel}</b>
              </span>
            </div>
          </div>
        ) : tab === "code" ? (
          <div className="typo-studio-code-grid">
            <div
              className="et-code-body typo-studio-editor"
              style={{
                fontFamily: codeStack,
                fontSize: `${Math.round(editorFontSize * scale * 10) / 10}px`,
                lineHeight: editorLineHeight,
                ...ligatureStyle,
              }}
            >
              <div className="et-code-line">
                <span className="et-ln num">1</span>
                <span className="et-code-src">
                  <span className="et-tok-kw">function</span> <span className="et-tok-fn">applyTypography</span>(root:{" "}
                  <span className="et-tok-type">HTMLElement</span>) {"{"}
                </span>
              </div>
              <div className="et-code-line is-active">
                <span className="et-ln num">2</span>
                <span className="et-code-src">
                  {"  "}const ok = size &gt;= <span className="et-tok-num">11</span> &amp;&amp; ratio !=={" "}
                  <span className="et-tok-num">0</span>;{" "}
                  <span className="typo-tok-cmt">{t("set.typo.studioEditorComment")}</span>
                </span>
              </div>
              <div className="et-code-line">
                <span className="et-ln num">3</span>
                <span className="et-code-src">
                  {"  "}return ok ? <span className="et-tok-str">&quot;ready&quot;</span> :{" "}
                  <span className="et-tok-str">&quot;fallback&quot;</span>
                  {";"}
                </span>
              </div>
            </div>
            <div
              className="et-diff-unified typo-studio-diff"
              style={{
                fontFamily: codeStack,
                fontSize: `${Math.round(editorFontSize * scale * 10) / 10}px`,
                lineHeight: editorLineHeight,
                ...ligatureStyle,
              }}
            >
              <div className="et-diff-line is-del">
                <span className="et-ln num">42</span>
                <span className="et-diff-sign" aria-hidden="true">
                  −
                </span>
                <span className="et-diff-code">
                  {"  "}font-size: <mark className="et-diff-wdel">12.5px</mark>
                  {";"}
                </span>
              </div>
              <div className="et-diff-line is-add">
                <span className="et-ln num">42</span>
                <span className="et-diff-sign" aria-hidden="true">
                  +
                </span>
                <span className="et-diff-code">
                  {"  "}font-size: <mark className="et-diff-wadd">var(--text-editor)</mark>
                  {";"}
                </span>
              </div>
            </div>
          </div>
        ) : (
          <div className="typo-studio-term-grid">
            <div
              className="et-term-body typo-studio-term"
              style={{
                fontFamily: terminalStack,
                fontSize: `${terminalFontSize}px`,
                lineHeight: terminalLineHeight,
              }}
            >
              <div className="et-term-line">
                <span className="et-term-dir">~/ramulus</span>
                <span className="et-term-branch">main</span>
                <span className="et-term-prompt">$</span>
                <span>pnpm verify:changed</span>
              </div>
              <div className="et-term-line">
                <span className="et-term-ok">✓</span>
                <span>workbench-ui</span>
                <span className="et-term-muted">{t("set.typo.studioTermResult")}</span>
              </div>
              <div className="et-term-line">
                <span className="et-term-dir">~/ramulus</span>
                <span className="et-term-prompt">$</span>
                <span>git log --oneline -n 1</span>
              </div>
            </div>
            <div className="et-typo-rows typo-studio-ui-rows" aria-hidden="true">
              <div className="et-typo-row is-active">
                <Icon name="folder" cls="xs" />
                <span className="ell">{t("set.typo.previewRowA")}</span>
                <span className="et-typo-pill num">3</span>
              </div>
              <div className="et-typo-row">
                <Icon name="check" cls="xs" />
                <span className="ell">{t("set.typo.previewRowB")}</span>
              </div>
            </div>
          </div>
        )}
      </div>
    </section>
  );
}

export function TypographyPage() {
  const api = useShell();
  const t = useT();
  const env = useDeviceEnvironment();
  const presetGroup = useId();
  const [saved, markSaved] = useSavedFlash();
  const [pickerRole, setPickerRole] = useState<FontRoleId | null>(null);

  const typography = useUi((s) => s.prefs.typography);
  const editor = useUi((s) => s.prefs.editor);
  const terminal = useUi((s) => s.prefs.terminal);
  const zoom = useUi((s) => s.prefs.zoom);
  const textScale = useUi((s) => s.prefs.textScale);
  const fontSmoothing = useUi((s) => s.prefs.fontSmoothing);

  // Preload bundled fonts while Typography Studio is open so preset & role previews show real typefaces.
  useEffect(() => {
    void preloadAllBundledFonts();
  }, []);

  const patchTypography = (patch: Partial<TypographyPrefs>, flashKey: string) => {
    api.ui.getState().set((s) => ({
      prefs: { ...s.prefs, typography: { ...s.prefs.typography, ...patch } },
    }));
    triggerHaptic(api.platform, api.ui, "selection");
    markSaved(flashKey);
  };

  const patchUnifiedCodeSize = (nextSize: number) => {
    const monoClamped = Math.max(11, Math.min(18, nextSize));
    const edClamped = Math.max(11, Math.min(22, nextSize));
    const termClamped = Math.max(10, Math.min(22, nextSize));
    api.ui.getState().set((s) => ({
      prefs: {
        ...s.prefs,
        typography: { ...s.prefs.typography, monoSize: monoClamped },
        editor: { ...s.prefs.editor, fontSize: edClamped },
        terminal: { ...s.prefs.terminal, fontSize: termClamped },
      },
    }));
    triggerHaptic(api.platform, api.ui, "selection");
    markSaved("sizes.unified");
  };

  const applyPreset = (id: TypographyPresetId) => {
    api.ui.getState().set((s) => ({
      prefs: applyTypographyPresetToPrefs(s.prefs, id),
    }));
    triggerHaptic(api.platform, api.ui, "selection");
    markSaved("presets");
  };

  const resetAll = () => {
    const def = defaultPrefs();
    const defEd = defaultEditorPrefs();
    const defTerm = defaultTerminalPrefs();
    api.ui.getState().set((s) => ({
      prefs: {
        ...s.prefs,
        typography: defaultTypographyPrefs(),
        textScale: def.textScale,
        zoom: def.zoom,
        fontSmoothing: def.fontSmoothing,
        editor: { ...s.prefs.editor, fontSize: defEd.fontSize, lineHeight: defEd.lineHeight },
        terminal: { ...s.prefs.terminal, fontSize: defTerm.fontSize, lineHeight: defTerm.lineHeight },
      },
    }));
    triggerHaptic(api.platform, api.ui, "medium");
    api.overlays.toast(t("set.saved"), { kind: "ok" });
  };

  const activePreset = detectTypographyPreset(typography, textScale, editor.fontSize, terminal.fontSize);
  const defEd = defaultEditorPrefs();
  const defTerm = defaultTerminalPrefs();
  const isCustomized =
    isTypographyCustomized(typography) ||
    textScale !== "standard" ||
    zoom !== 1 ||
    fontSmoothing !== "antialiased" ||
    editor.fontSize !== defEd.fontSize ||
    editor.lineHeight !== defEd.lineHeight ||
    terminal.fontSize !== defTerm.fontSize ||
    terminal.lineHeight !== defTerm.lineHeight;

  const roleDisplay = (role: FontRoleId): { label: string; badge: MessageKey; stack: string; missing: boolean } => {
    if (role === "ui") {
      const stack = resolveUiFontStack(typography);
      if (typography.uiFont === "custom" && typography.uiFontCustom) {
        return {
          label: typography.uiFontCustom,
          badge: "set.typo.badge.local",
          stack,
          missing: !probeFontInstalled(typography.uiFontCustom),
        };
      }
      return {
        label: t(fontLabelKeyForPreset(typography.uiFont)),
        badge:
          typography.uiFont === "inter" || typography.uiFont === "serif"
            ? "set.typo.badge.bundled"
            : "set.typo.badge.system",
        stack,
        missing: false,
      };
    }
    if (role === "prose") {
      const stack = resolveProseFontStack(typography);
      if (typography.proseFont === "custom" && typography.proseFontCustom) {
        return {
          label: typography.proseFontCustom,
          badge: "set.typo.badge.local",
          stack,
          missing: !probeFontInstalled(typography.proseFontCustom),
        };
      }
      return {
        label: t(fontLabelKeyForPreset(typography.proseFont)),
        badge:
          typography.proseFont === "follow-ui"
            ? "set.typo.badge.follow"
            : typography.proseFont === "inter" ||
                typography.proseFont === "editorial-serif" ||
                typography.proseFont === "book-kaiti"
              ? "set.typo.badge.bundled"
              : "set.typo.badge.system",
        stack,
        missing: false,
      };
    }
    if (role === "code") {
      const stack = resolveCodeFontStack(typography);
      if (typography.codeFont === "custom" && typography.codeFontCustom) {
        return {
          label: typography.codeFontCustom,
          badge: "set.typo.badge.local",
          stack,
          missing: !probeFontInstalled(typography.codeFontCustom),
        };
      }
      return {
        label: t(fontLabelKeyForPreset(typography.codeFont)),
        badge:
          typography.codeFont === "jetbrains-mono" || typography.codeFont === "fira-code"
            ? "set.typo.badge.bundled"
            : "set.typo.badge.system",
        stack,
        missing: false,
      };
    }
    const stack = resolveTerminalFontStack(typography);
    if (typography.terminalFont === "custom" && typography.terminalFontCustom) {
      return {
        label: typography.terminalFontCustom,
        badge: "set.typo.badge.local",
        stack,
        missing: !probeFontInstalled(typography.terminalFontCustom),
      };
    }
    return {
      label: t(fontLabelKeyForPreset(typography.terminalFont)),
      badge:
        typography.terminalFont === "follow-code"
          ? "set.typo.badge.follow"
          : typography.terminalFont === "jetbrains-mono" || typography.terminalFont === "fira-code"
            ? "set.typo.badge.bundled"
            : "set.typo.badge.system",
      stack,
      missing: false,
    };
  };

  const pickerProps = pickerRole
    ? {
        role: pickerRole,
        preset:
          pickerRole === "ui"
            ? typography.uiFont
            : pickerRole === "prose"
              ? typography.proseFont
              : pickerRole === "code"
                ? typography.codeFont
                : typography.terminalFont,
        customFamily:
          pickerRole === "ui"
            ? typography.uiFontCustom
            : pickerRole === "prose"
              ? typography.proseFontCustom
              : pickerRole === "code"
                ? typography.codeFontCustom
                : typography.terminalFontCustom,
        effectiveStack: roleDisplay(pickerRole).stack,
      }
    : null;

  const renderRoleRow = (role: FontRoleId) => {
    const info = roleDisplay(role);
    return (
      <div key={role} className="set-row typo-role-row" data-setting={`set.typo.role.${role}`} tabIndex={-1}>
        <div className="rt">
          <b>{t(`set.typo.role.${role}` as MessageKey)}</b>
          <span className="set-sub">{t(`set.typo.role.${role}Sub` as MessageKey)}</span>
        </div>
        <div className="ctl">
          <button
            type="button"
            className="typo-role-trigger"
            aria-label={`${t(`set.typo.role.${role}` as MessageKey)}: ${info.label}`}
            onClick={() => setPickerRole(role)}
          >
            <span className="typo-role-val ell" style={{ fontFamily: info.stack }}>
              {info.label}
            </span>
            <span className={`typo-pill${info.missing ? " is-warn" : ""}`}>
              {info.missing ? t("set.typo.pickerMissing") : t(info.badge)}
            </span>
            <Icon name="chev" cls="xs" />
          </button>
        </div>
      </div>
    );
  };

  return (
    <div className="typo-page">
      <PageHead
        title={t("set.typography")}
        actions={
          isCustomized ? (
            <button type="button" className="btn sm ghost" onClick={resetAll}>
              <Icon name="reset" cls="xs" />
              {t("set.editor.resetAll")}
            </button>
          ) : null
        }
      />

      {/* 1. Live Multi-Scene Typography Studio */}
      <TypographyStudioPreview
        typography={typography}
        editorFontSize={editor.fontSize}
        editorLineHeight={editor.lineHeight}
        terminalFontSize={terminal.fontSize}
        terminalLineHeight={terminal.lineHeight}
        textScale={textScale}
      />

      {/* 2. Curated Style Presets */}
      <SetSection
        setting="set.typo.presetsSection"
        title={t("set.typo.presetsSection")}
        actions={
          <>
            {activePreset === "custom" ? (
              <span className="typo-pill is-accent">{t("set.typo.presetCustom")}</span>
            ) : null}
            {saved === "presets" ? (
              <span className="set-save" role="status" aria-live="polite">
                {t("set.saved")}
              </span>
            ) : null}
          </>
        }
      >
        <div className="typo-style-presets" role="radiogroup" aria-label={t("set.typo.presetsSection")}>
          {TYPOGRAPHY_PRESETS.map((preset) => {
            const active = activePreset === preset.id;
            return (
              <label key={preset.id} className={`typo-style-card${active ? " is-active" : ""}`}>
                <input type="radio" name={presetGroup} checked={active} onChange={() => applyPreset(preset.id)} />
                <span className="typo-style-specimen" aria-hidden="true">
                  <span className="typo-style-glyph" style={{ fontFamily: preset.previewProseStack }}>
                    {t(`set.typo.presetSpecimen.${preset.id}` as MessageKey)}
                  </span>
                  <span className="typo-style-code-chip" style={{ fontFamily: preset.previewCodeStack }}>
                    {preset.typography.monoSize}px
                  </span>
                </span>
                <span className="typo-style-copy">
                  <span className="typo-style-head">
                    <b>{t(`set.typo.preset.${preset.id}` as MessageKey)}</b>
                    <span className={`typo-font-check${active ? " is-on" : ""}`} aria-hidden="true">
                      <Icon name="check" cls="xs" />
                    </span>
                  </span>
                  <small>{t(`set.typo.preset.${preset.id}Desc` as MessageKey)}</small>
                </span>
              </label>
            );
          })}
        </div>
      </SetSection>

      {/* 3. Core Fonts & Sizes */}
      <SetSection setting="set.typo.fontsSection" title={t("set.typo.fontsSection")}>
        {renderRoleRow("ui")}
        {renderRoleRow("code")}

        <Row
          setting="set.textScale"
          title={t("set.textScale")}
          sub={t("set.textScale.sub")}
          saved={saved === "sizes.textScale"}
        >
          <Seg<TextScale>
            label={t("set.textScale")}
            value={textScale}
            options={TEXT_SCALES.map((scale) => [scale, t(`set.textScale.${scale}` as MessageKey)])}
            onChange={(next) => {
              api.ui.getState().set((s) => ({ prefs: { ...s.prefs, textScale: next } }));
              triggerHaptic(api.platform, api.ui, "selection");
              markSaved("sizes.textScale");
            }}
          />
        </Row>

        <Row
          setting="set.appearance.proseSize"
          title={t("set.appearance.proseSize")}
          sub={t("set.appearance.proseSizeSub")}
          saved={saved === "sizes.prose"}
        >
          <RangeSlider
            label={t("set.appearance.proseSize")}
            min={13}
            max={22}
            step={1}
            value={typography.proseSize}
            defaultValue={15}
            unit="px"
            onChange={(next) => patchTypography({ proseSize: next }, "sizes.prose")}
          />
        </Row>

        <Row
          setting="set.appearance.monoSize"
          title={typography.syncCodeSizes ? t("set.typo.unifiedCodeSize") : t("set.appearance.monoSize")}
          sub={typography.syncCodeSizes ? t("set.typo.unifiedCodeSizeSub") : t("set.appearance.monoSizeSub")}
          saved={saved === "sizes.unified" || saved === "sizes.mono"}
        >
          <RangeSlider
            label={typography.syncCodeSizes ? t("set.typo.unifiedCodeSize") : t("set.appearance.monoSize")}
            min={11}
            max={18}
            step={1}
            value={typography.monoSize}
            defaultValue={13}
            unit="px"
            onChange={(next) =>
              typography.syncCodeSizes ? patchUnifiedCodeSize(next) : patchTypography({ monoSize: next }, "sizes.mono")
            }
          />
        </Row>
      </SetSection>

      {/* 4. Interface Density & Reading Measure */}
      <SetSection setting="set.typo.layoutSection" title={t("set.typo.layoutSection")}>
        <Row
          setting="set.appearance.density"
          title={t("set.appearance.density")}
          sub={t("set.appearance.densitySub")}
          saved={saved === "layout.density"}
        >
          <Seg<UiDensity>
            label={t("set.appearance.density")}
            value={typography.density}
            options={[
              ["compact", t("set.appearance.densityCompact")],
              ["standard", t("set.appearance.densityStandard")],
              ["comfortable", t("set.appearance.densityComfortable")],
            ]}
            onChange={(next) => patchTypography({ density: next }, "layout.density")}
          />
        </Row>

        {env.formFactor !== "phone" ? (
          <Row
            setting="set.appearance.readingWidth"
            title={t("set.appearance.readingWidth")}
            sub={t("set.appearance.readingWidthSub")}
            saved={saved === "layout.width"}
          >
            <Seg<ReadingWidth>
              label={t("set.appearance.readingWidth")}
              value={typography.readingWidth}
              options={[
                ["narrow", t("set.appearance.readingNarrow")],
                ["standard", t("set.appearance.readingStandard")],
                ["wide", t("set.appearance.readingWide")],
                ["full", t("set.appearance.readingFull")],
              ]}
              onChange={(next) => patchTypography({ readingWidth: next }, "layout.width")}
            />
          </Row>
        ) : null}
      </SetSection>

      {/* 5. Progressive disclosure for fine-grained fonts, line heights & rendering */}
      <Disclosure variant="section" className="set-disc-standalone" summary={t("set.typo.advancedSection")}>
        {renderRoleRow("prose")}
        {renderRoleRow("terminal")}

        <Row
          setting="set.typo.ligatures"
          title={t("set.typo.ligatures")}
          sub={t("set.typo.ligaturesSub")}
          saved={saved === "font.ligatures"}
        >
          <button
            type="button"
            className="switch"
            role="switch"
            aria-checked={typography.codeLigatures}
            aria-label={t("set.typo.ligatures")}
            onClick={() => patchTypography({ codeLigatures: !typography.codeLigatures }, "font.ligatures")}
          />
        </Row>

        {typography.terminalNerdFallback !== defaultTypographyPrefs().terminalNerdFallback ? (
          <Row setting="set.typo.nerdFallback" title={t("set.typo.nerdFallback")} sub={t("set.typo.nerdFallbackSub")}>
            <button
              type="button"
              className="btn sm"
              onClick={() =>
                patchTypography({ terminalNerdFallback: defaultTypographyPrefs().terminalNerdFallback }, "font.nerd")
              }
            >
              {t("set.appearance.reset")}
            </button>
          </Row>
        ) : null}

        <Row
          setting="set.typo.smoothing"
          title={t("set.typo.smoothing")}
          sub={t("set.typo.smoothingSub")}
          saved={saved === "font.smoothing"}
        >
          <Seg<FontSmoothing>
            label={t("set.typo.smoothing")}
            value={fontSmoothing}
            options={[
              ["antialiased", t("set.typo.smoothingAntialiased")],
              ["auto", t("set.typo.smoothingAuto")],
            ]}
            onChange={(next) => {
              api.ui.getState().set((s) => ({ prefs: { ...s.prefs, fontSmoothing: next } }));
              triggerHaptic(api.platform, api.ui, "selection");
              markSaved("font.smoothing");
            }}
          />
        </Row>

        <Row
          setting="set.typo.proseLineHeight"
          title={t("set.typo.proseLineHeight")}
          sub={t("set.typo.proseLineHeightSub")}
          saved={saved === "sizes.proseLH"}
        >
          <div className="typo-slider-with-chips">
            <div className="typo-quick-chips">
              {(
                [
                  [1.5, "set.typo.leadingTight"],
                  [1.65, "set.typo.leadingStandard"],
                  [1.8, "set.typo.leadingRelaxed"],
                ] as const
              ).map(([val, key]) => (
                <button
                  key={val}
                  type="button"
                  className={`typo-chip${Math.abs(typography.proseLineHeight - val) < 0.02 ? " is-active" : ""}`}
                  onClick={() => patchTypography({ proseLineHeight: val }, "sizes.proseLH")}
                >
                  {t(key)}
                </button>
              ))}
            </div>
            <RangeSlider
              label={t("set.typo.proseLineHeight")}
              min={1.45}
              max={1.95}
              step={0.05}
              value={typography.proseLineHeight}
              defaultValue={1.65}
              formatValue={(v) => `${v.toFixed(2)}×`}
              onChange={(next) => patchTypography({ proseLineHeight: Math.round(next * 100) / 100 }, "sizes.proseLH")}
            />
          </div>
        </Row>

        <Row
          setting="set.typo.syncCodeSizes"
          title={t("set.typo.syncCodeSizes")}
          sub={t("set.typo.syncCodeSizesSub")}
          saved={saved === "sizes.sync"}
        >
          <button
            type="button"
            className="switch"
            role="switch"
            aria-checked={typography.syncCodeSizes}
            aria-label={t("set.typo.syncCodeSizes")}
            onClick={() => {
              const next = !typography.syncCodeSizes;
              api.ui.getState().set((s) => ({
                prefs: {
                  ...s.prefs,
                  typography: { ...s.prefs.typography, syncCodeSizes: next },
                  ...(next
                    ? {
                        editor: { ...s.prefs.editor, fontSize: s.prefs.typography.monoSize },
                        terminal: { ...s.prefs.terminal, fontSize: s.prefs.typography.monoSize },
                      }
                    : {}),
                },
              }));
              triggerHaptic(api.platform, api.ui, "selection");
              markSaved("sizes.sync");
            }}
          />
        </Row>

        {!typography.syncCodeSizes ? (
          <>
            <Row
              setting="set.editor.fontSize"
              title={t("set.editor.fontSize")}
              sub={t("set.editor.fontSizeSub")}
              saved={saved === "sizes.ed"}
            >
              <RangeSlider
                label={t("set.editor.fontSize")}
                min={11}
                max={22}
                step={1}
                value={editor.fontSize}
                defaultValue={13}
                unit="px"
                onChange={(next) => {
                  api.ui
                    .getState()
                    .set((s) => ({ prefs: { ...s.prefs, editor: { ...s.prefs.editor, fontSize: next } } }));
                  triggerHaptic(api.platform, api.ui, "selection");
                  markSaved("sizes.ed");
                }}
              />
            </Row>
            <Row
              setting="set.term.fontSize"
              title={t("set.term.fontSize")}
              sub={t("set.term.fontSizeSub")}
              saved={saved === "sizes.term"}
            >
              <RangeSlider
                label={t("set.term.fontSize")}
                min={10}
                max={22}
                step={1}
                value={terminal.fontSize}
                defaultValue={13}
                unit="px"
                onChange={(next) => {
                  api.ui
                    .getState()
                    .set((s) => ({ prefs: { ...s.prefs, terminal: { ...s.prefs.terminal, fontSize: next } } }));
                  triggerHaptic(api.platform, api.ui, "selection");
                  markSaved("sizes.term");
                }}
              />
            </Row>
          </>
        ) : null}

        <Row
          setting="set.typo.editorLineHeight"
          title={t("set.typo.editorLineHeight")}
          sub={t("set.typo.editorLineHeightSub")}
          saved={saved === "sizes.edLH"}
        >
          <RangeSlider
            label={t("set.typo.editorLineHeight")}
            min={1.3}
            max={2.0}
            step={0.05}
            value={editor.lineHeight}
            defaultValue={1.65}
            formatValue={(v) => `${v.toFixed(2)}×`}
            onChange={(next) => {
              const v = Math.round(next * 100) / 100;
              api.ui.getState().set((s) => ({ prefs: { ...s.prefs, editor: { ...s.prefs.editor, lineHeight: v } } }));
              triggerHaptic(api.platform, api.ui, "selection");
              markSaved("sizes.edLH");
            }}
          />
        </Row>

        <Row
          setting="set.term.lineHeight"
          title={t("set.term.lineHeight")}
          sub={t("set.term.lineHeightSub")}
          saved={saved === "sizes.termLH"}
        >
          <RangeSlider
            label={t("set.term.lineHeight")}
            min={1.0}
            max={1.8}
            step={0.05}
            value={terminal.lineHeight}
            defaultValue={1.35}
            formatValue={(v) => `${v.toFixed(2)}×`}
            onChange={(next) => {
              const v = Math.round(next * 100) / 100;
              api.ui
                .getState()
                .set((s) => ({ prefs: { ...s.prefs, terminal: { ...s.prefs.terminal, lineHeight: v } } }));
              triggerHaptic(api.platform, api.ui, "selection");
              markSaved("sizes.termLH");
            }}
          />
        </Row>
      </Disclosure>

      {pickerProps ? (
        <FontPickerSheet
          role={pickerProps.role}
          preset={pickerProps.preset}
          customFamily={pickerProps.customFamily}
          effectiveStack={pickerProps.effectiveStack}
          onSelectPreset={(nextPreset) => {
            if (pickerProps.role === "ui") patchTypography({ uiFont: nextPreset as UiFontPreset }, "font.ui");
            else if (pickerProps.role === "prose")
              patchTypography({ proseFont: nextPreset as ProseFontPreset }, "font.prose");
            else if (pickerProps.role === "code")
              patchTypography({ codeFont: nextPreset as CodeFontPreset }, "font.code");
            else patchTypography({ terminalFont: nextPreset as TerminalFontPreset }, "font.terminal");
          }}
          onSelectCustom={(family) => {
            if (pickerProps.role === "ui") patchTypography({ uiFont: "custom", uiFontCustom: family }, "font.ui");
            else if (pickerProps.role === "prose")
              patchTypography({ proseFont: "custom", proseFontCustom: family }, "font.prose");
            else if (pickerProps.role === "code")
              patchTypography({ codeFont: "custom", codeFontCustom: family }, "font.code");
            else patchTypography({ terminalFont: "custom", terminalFontCustom: family }, "font.terminal");
          }}
          onClose={() => setPickerRole(null)}
        />
      ) : null}
    </div>
  );
}
