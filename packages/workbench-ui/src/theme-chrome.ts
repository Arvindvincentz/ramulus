// Single Source of Truth (SSOT) for palette chrome colors and first-paint boot hydration.
// Consumed at runtime by `theme-transition.ts` and at build time by `vite-boot-plugin.ts`
// (for both @ramulus/web and @ramulus/mobile) so H5 and native shells never drift.
import { PALETTE_BRAND_MARK_COLORS } from "./brand-mark.ts";
import { AMBIENT_BACKDROP_PRESETS, DEFAULT_AMBIENT_BACKDROP } from "./state/ambient-backdrop.ts";
import {
  CODE_FONT_STACKS,
  PROSE_FONT_STACKS,
  READING_WIDTH_VALUE,
  TEXT_SCALE_FACTOR,
  UI_FONT_STACKS,
} from "./state/typography.ts";

import { softGlass } from "./windows.ts";

export type GlassPreset = "solid" | "soft" | "airy" | "photo";
export function glassPreset(preset: GlassPreset, dark: boolean, compact = false) {
  if (preset === "solid") return { frame: 0, stage: null };
  if (preset === "airy") return { frame: 90, stage: null };
  if (compact) return { frame: 25, stage: null };
  if (preset === "photo") return { frame: 25, stage: 0 };
  return dark
    ? { frame: softGlass.darkGlass, stage: softGlass.darkStageGlass }
    : { frame: softGlass.glass, stage: softGlass.stageGlass };
}

/** A narrow window must not overwrite hidden wide-layout overrides. */
export function glassPatch(dark: boolean, compact: boolean, { frame, stage }: ReturnType<typeof glassPreset>) {
  return dark
    ? { darkGlass: frame, ...(!compact && { darkStageGlass: stage }) }
    : { glass: frame, ...(!compact && { stageGlass: stage }) };
}

export const BOOT_PALETTES = ["ramulus", "paper", "rose", "iris", "slate", "neutral"] as const;
export type BootPalette = (typeof BOOT_PALETTES)[number];
export type BootAppearance = "light" | "dark";

export interface PaletteChromeColorSet {
  /** Top bar / reading stage background (used on Phone status bar, WebView canvas & browser bar). */
  surface: string;
  /** Chrome / rail / sidebar tint (used on Tablet & Desktop window chrome). */
  sidebar: string;
}

export const DEFAULT_THEME_PALETTE: BootPalette = "neutral";

/** Exact palette hex colors matching `styles/palettes.css` for `<meta name="theme-color">`, splash, and native SystemBars. */
export const PALETTE_CHROME_COLORS: Record<BootPalette, Record<BootAppearance, PaletteChromeColorSet>> = {
  ramulus: {
    light: { surface: "#fbfcfa", sidebar: "#f1f5f1" },
    dark: { surface: "#171d1a", sidebar: "#131815" },
  },
  paper: {
    light: { surface: "#fdfbf7", sidebar: "#f4efe6" },
    dark: { surface: "#1c1814", sidebar: "#161310" },
  },
  rose: {
    light: { surface: "#fdfafb", sidebar: "#f6eff1" },
    dark: { surface: "#1d171c", sidebar: "#171216" },
  },
  iris: {
    light: { surface: "#fbfafd", sidebar: "#f1eff8" },
    dark: { surface: "#191722", sidebar: "#14131c" },
  },
  slate: {
    light: { surface: "#f9fbfd", sidebar: "#eff3f8" },
    dark: { surface: "#161c25", sidebar: "#11161d" },
  },
  neutral: {
    light: { surface: "#ffffff", sidebar: "#f4f5f7" },
    dark: { surface: "#18191e", sidebar: "#131418" },
  },
};

export const GLASS_DEFAULT = 0;
export const GLASS_DARK_DEFAULT = 0;
// Profiles saved before per-appearance controls used a shared slider capped at 75% in dark mode.
export const LEGACY_DARK_GLASS_CAP = 75;
export const DEFAULT_SURFACE_GLASS = GLASS_DEFAULT / 100;
export const DEFAULT_DARK_SURFACE_GLASS = GLASS_DARK_DEFAULT / 100;
/** Subtle follow ratio applied when stage translucency follows the master translucency slider (`stageGlass === null`). */
export const STAGE_GLASS_FOLLOW_RATIO = 0.55;
export const STAGE_SCALE_MIN = 0.75;
export const STAGE_SCALE_MAX = 1.5;
export const STAGE_SCALE_DEFAULT = 1;
export const CORNER_FIT_DEFAULT = "off";

export function defaultGlassForAppearance(appearance: BootAppearance): number {
  return appearance === "dark" ? GLASS_DARK_DEFAULT : GLASS_DEFAULT;
}

export function resolveEffectiveGlass(glass: number, darkGlass: number, appearance: BootAppearance): number {
  return appearance === "dark" ? darkGlass : glass;
}

export function resolveFollowedStageGlass(glass: number, darkGlass: number, appearance: BootAppearance): number {
  const base = resolveEffectiveGlass(glass, darkGlass, appearance);
  if (base <= 0) return 0;
  return Math.max(5, Math.min(100, Math.round((base * STAGE_GLASS_FOLLOW_RATIO) / 5) * 5));
}

export function resolveEffectiveStageGlass(
  glass: number,
  darkGlass: number,
  stageGlass: number | null,
  darkStageGlass: number | null,
  appearance: BootAppearance,
): number {
  const override = appearance === "dark" ? darkStageGlass : stageGlass;
  if (typeof override === "number" && Number.isFinite(override)) {
    return Math.max(0, Math.min(100, Math.round(override)));
  }
  return resolveFollowedStageGlass(glass, darkGlass, appearance);
}

/**
 * Generates the synchronous `<head>` inline boot script shared by Web/H5 and Mobile Capacitor shells.
 * Restores theme, dual darkTheme, appearance, typography (fonts, sizes, line-height, reading width,
 * ligatures, density), textScale, fontSmoothing, surface glass, zoom, locale, `<meta name="theme-color">`,
 * and initial document background before first paint (zero FOUC).
 */
export function generateWorkbenchBootScript(): string {
  const themesJson = JSON.stringify(
    Object.fromEntries(
      BOOT_PALETTES.map((name) => [
        name,
        {
          light: PALETTE_CHROME_COLORS[name].light.surface,
          dark: PALETTE_CHROME_COLORS[name].dark.surface,
        },
      ]),
    ),
  );
  const sidebarsJson = JSON.stringify(
    Object.fromEntries(
      BOOT_PALETTES.map((name) => [
        name,
        {
          light: PALETTE_CHROME_COLORS[name].light.sidebar,
          dark: PALETTE_CHROME_COLORS[name].dark.sidebar,
        },
      ]),
    ),
  );
  const launchInks = Object.fromEntries(
    BOOT_PALETTES.map((name) => [
      name,
      {
        light: PALETTE_BRAND_MARK_COLORS[name].light.bg,
        dark: PALETTE_BRAND_MARK_COLORS[name].dark.bg,
      },
    ]),
  );
  const textScalesJson = JSON.stringify(TEXT_SCALE_FACTOR);
  const uiFontsJson = JSON.stringify(UI_FONT_STACKS);
  const proseFontsJson = JSON.stringify(PROSE_FONT_STACKS);
  const codeFontsJson = JSON.stringify(CODE_FONT_STACKS);
  const readingWidthsJson = JSON.stringify(READING_WIDTH_VALUE);

  return [
    "(() => {",
    "  const r = document.documentElement;",
    `  const themes = ${themesJson};`,
    `  const sidebars = ${sidebarsJson};`,
    `  const textScales = ${textScalesJson};`,
    `  const uiFonts = ${uiFontsJson};`,
    `  const proseFonts = ${proseFontsJson};`,
    `  const codeFonts = ${codeFontsJson};`,
    `  const readingWidths = ${readingWidthsJson};`,
    "  const fmtCustom = (raw) => {",
    '    if (typeof raw !== "string") return "";',
    '    const clean = raw.replace(/[\\u0000-\\u001f\\u007f]/g, "").replace(/[;{}()\\\\<>`"\'@]/g, " ").replace(/\\burl\\s*:/gi, "").replace(/\\s+/g, " ").trim();',
    '    if (!clean) return "";',
    '    const gen = { serif: 1, "sans-serif": 1, monospace: 1, cursive: 1, fantasy: 1, "system-ui": 1, "ui-serif": 1, "ui-sans-serif": 1, "ui-monospace": 1, "ui-rounded": 1 };',
    '    return clean.split(",").map((s) => s.trim()).filter(Boolean).slice(0, 4).map((n) => (gen[n.toLowerCase()] ? n.toLowerCase() : \'"\' + n + \'"\')).join(", ");',
    "  };",
    `  let theme = ${JSON.stringify(DEFAULT_THEME_PALETTE)};`,
    "  let darkTheme = null;",
    "  let customThemeId = null;",
    "  let darkCustomThemeId = null;",
    '  let appearance = "light";',
    `  let glass = ${GLASS_DEFAULT};`,
    `  let darkGlass = ${GLASS_DARK_DEFAULT};`,
    "  let hasDarkGlass = false;",
    "  let hasGlass = false;",
    "  let stageGlass = null;",
    "  let darkStageGlass = null;",
    `  let backdrop = ${JSON.stringify(DEFAULT_AMBIENT_BACKDROP)};`,
    `  const backdrops = ${JSON.stringify(AMBIENT_BACKDROP_PRESETS)};`,
    `  let stageScale = ${STAGE_SCALE_DEFAULT};`,
    '  let density = "standard";',
    '  let readingWidth = "standard";',
    '  let textScale = "standard";',
    `  let cornerFit = ${JSON.stringify(CORNER_FIT_DEFAULT)};`,
    '  let fontSmoothing = "antialiased";',
    "  let zoom = 1;",
    "  let proseSize = 15;",
    "  let proseLineHeight = 1.65;",
    "  let monoSize = 13;",
    "  let editorFontSize = 13;",
    "  let editorLineHeight = 1.65;",
    "  let codeLigatures = true;",
    "  let uiStack = uiFonts.system;",
    "  let proseStack = uiFonts.system;",
    '  let codeStack = codeFonts["system-mono"];',
    '  let locale = "";',
    "  try {",
    "    const isRemote =",
    '      (typeof location !== "undefined" && /^\\/(?:invite|app|remote)(?:\\/|$)/i.test(location.pathname || "")) ||',
    "      (() => {",
    "        const wm = document.querySelector('meta[name=\"ramulus-web-mode\"]');",
    '        return typeof wm?.getAttribute === "function" && (wm.getAttribute("content") || "").trim().toLowerCase() === "remote";',
    "      })();",
    "    const raw = isRemote",
    '      ? localStorage.getItem("ramulus.workbench.remote.v1") || localStorage.getItem("ramulus.workbench.v1")',
    '      : localStorage.getItem("ramulus.workbench.v1") || localStorage.getItem("ramulus.workbench.remote.v1");',
    "    if (raw) {",
    "      const p = JSON.parse(raw)?.state?.prefs;",
    "      if (p) {",
    '        if (typeof p.theme === "string" && themes[p.theme]) theme = p.theme;',
    '        if (typeof p.darkTheme === "string" && themes[p.darkTheme]) darkTheme = p.darkTheme;',
    '        if (typeof p.customThemeId === "string" && p.customThemeId) customThemeId = p.customThemeId;',
    '        if (typeof p.darkCustomThemeId === "string" && p.darkCustomThemeId) darkCustomThemeId = p.darkCustomThemeId;',
    '        if (p.appearance === "light" || p.appearance === "dark" || p.appearance === "system") appearance = p.appearance;',
    '        if (typeof p.glass === "number" && isFinite(p.glass)) { glass = Math.min(100, Math.max(0, Math.round(p.glass))); hasGlass = true; }',
    '        if (typeof p.darkGlass === "number" && isFinite(p.darkGlass)) { darkGlass = Math.min(100, Math.max(0, Math.round(p.darkGlass))); hasDarkGlass = true; }',
    '        if (typeof p.stageGlass === "number" && isFinite(p.stageGlass)) stageGlass = Math.min(100, Math.max(0, Math.round(p.stageGlass)));',
    '        if (typeof p.darkStageGlass === "number" && isFinite(p.darkStageGlass)) darkStageGlass = Math.min(100, Math.max(0, Math.round(p.darkStageGlass)));',
    "        if (backdrops.includes(p.backdrop)) backdrop = p.backdrop;",
    `        if (typeof p.stageScale === "number" && isFinite(p.stageScale)) stageScale = Math.round(Math.min(${STAGE_SCALE_MAX}, Math.max(${STAGE_SCALE_MIN}, p.stageScale)) * 100) / 100;`,
    '        if (typeof p.textScale === "string" && textScales[p.textScale]) textScale = p.textScale;',
    '        if (p.cornerFit === "auto" || p.cornerFit === "standard" || p.cornerFit === "large" || p.cornerFit === "off") cornerFit = p.cornerFit;',
    '        if (p.fontSmoothing === "antialiased" || p.fontSmoothing === "auto") fontSmoothing = p.fontSmoothing;',
    '        if (typeof p.zoom === "number" && isFinite(p.zoom)) zoom = Math.min(2.5, Math.max(0.5, p.zoom));',
    '        if (typeof p.locale === "string" && ["zh-CN","zh-TW","en","ja","ko","es","fr","de","pt-BR","ru"].includes(p.locale)) locale = p.locale;',
    '        else if (p.locale === "system") locale = "";',
    "        const ty = p.typography;",
    '        if (ty && typeof ty === "object") {',
    '          if (ty.density === "compact" || ty.density === "standard" || ty.density === "comfortable") density = ty.density;',
    '          if (typeof ty.readingWidth === "string" && readingWidths[ty.readingWidth]) readingWidth = ty.readingWidth;',
    '          if (typeof ty.proseSize === "number" && isFinite(ty.proseSize)) proseSize = Math.min(22, Math.max(13, Math.round(ty.proseSize)));',
    '          if (typeof ty.proseLineHeight === "number" && isFinite(ty.proseLineHeight)) proseLineHeight = Math.round(Math.min(1.95, Math.max(1.45, ty.proseLineHeight)) * 100) / 100;',
    '          if (typeof ty.monoSize === "number" && isFinite(ty.monoSize)) monoSize = Math.min(18, Math.max(11, Math.round(ty.monoSize)));',
    '          if (typeof ty.codeLigatures === "boolean") codeLigatures = ty.codeLigatures;',
    '          if (ty.uiFont === "custom") { const c = fmtCustom(ty.uiFontCustom); if (c) uiStack = c + ", " + uiFonts.system; }',
    '          else if (typeof ty.uiFont === "string" && uiFonts[ty.uiFont]) uiStack = uiFonts[ty.uiFont];',
    '          if (ty.proseFont === "follow-ui" || !ty.proseFont) proseStack = uiStack;',
    '          else if (ty.proseFont === "custom") { const c = fmtCustom(ty.proseFontCustom); proseStack = c ? c + ", " + uiFonts.system : uiStack; }',
    '          else if (typeof ty.proseFont === "string" && proseFonts[ty.proseFont]) proseStack = proseFonts[ty.proseFont];',
    '          if (ty.codeFont === "custom") { const c = fmtCustom(ty.codeFontCustom); if (c) codeStack = c + ", " + codeFonts["system-mono"]; }',
    '          else if (typeof ty.codeFont === "string" && codeFonts[ty.codeFont]) codeStack = codeFonts[ty.codeFont];',
    "        }",
    "        const ed = p.editor;",
    '        if (ed && typeof ed === "object") {',
    '          if (typeof ed.fontSize === "number" && isFinite(ed.fontSize)) editorFontSize = Math.min(22, Math.max(11, Math.round(ed.fontSize)));',
    '          if (typeof ed.lineHeight === "number" && isFinite(ed.lineHeight)) editorLineHeight = Math.round(Math.min(2, Math.max(1.3, ed.lineHeight)) * 100) / 100;',
    "        }",
    "      }",
    "    }",
    "  } catch {}",
    "  const dark =",
    '    appearance === "system"',
    '      ? (window.matchMedia?.("(prefers-color-scheme: dark)").matches ?? false)',
    '      : appearance === "dark";',
    '  const resolved = dark ? "dark" : "light";',
    '  const effectiveTheme = resolved === "dark" && darkTheme ? darkTheme : theme;',
    "  r.dataset.theme = effectiveTheme;",
    "  r.dataset.appearance = resolved;",
    "  r.dataset.density = density;",
    "  r.dataset.readingWidth = readingWidth;",
    "  r.dataset.textScale = textScale;",
    "  r.dataset.cornerFit = cornerFit;",
    '  r.dataset.codeLigatures = codeLigatures ? "on" : "off";',
    "  r.dataset.fontSmoothing = fontSmoothing;",
    '  r.style.setProperty("--text-scale", String(textScales[textScale] ?? 1));',
    '  r.style.setProperty("--font-sans", uiStack);',
    '  r.style.setProperty("--font-ui", uiStack);',
    '  r.style.setProperty("--font-prose", proseStack);',
    '  r.style.setProperty("--font-mono", codeStack);',
    '  r.style.setProperty("--prose-size", proseSize + "px");',
    '  r.style.setProperty("--prose-leading", String(proseLineHeight));',
    '  r.style.setProperty("--mono-size", monoSize + "px");',
    '  r.style.setProperty("--editor-font-size", editorFontSize + "px");',
    '  r.style.setProperty("--editor-line-height", String(editorLineHeight));',
    '  r.style.setProperty("--reading-width", readingWidths[readingWidth] || "780px");',
    `  const effectiveGlass = resolved === "dark" ? (hasDarkGlass || !hasGlass ? darkGlass : Math.min(glass, ${LEGACY_DARK_GLASS_CAP})) : glass;`,
    "  const effW = window.innerWidth / zoom;",
    "  const effH = window.innerHeight / zoom;",
    "  const isMobileVp = effW < 720 || (effW <= 900 && effH <= 500);",
    '  const stageOverride = isMobileVp ? null : resolved === "dark" ? darkStageGlass : stageGlass;',
    `  const effectiveStageGlass = stageOverride !== null ? stageOverride : effectiveGlass <= 0 ? 0 : Math.min(100, Math.max(5, Math.round((effectiveGlass * ${STAGE_GLASS_FOLLOW_RATIO}) / 5) * 5));`,
    '  const nativeTl = r.hasAttribute("data-native-translucency");',
    '  const reducedTp = (window.matchMedia?.("(prefers-reduced-transparency: reduce)").matches ?? false) || r.dataset.nativeReducedTransparency === "true";',
    "  const effNative = !reducedTp && nativeTl && (effectiveGlass > 0 || effectiveStageGlass > 0);",
    '  if (!effNative) r.removeAttribute("data-native-translucency");',
    "  const surfaceGlass = reducedTp ? 0 : effectiveGlass / 100;",
    "  const stageTl = reducedTp ? 0 : effectiveStageGlass / 100;",
    '  const backdropActive = !reducedTp && !effNative && backdrop !== "none" && (surfaceGlass > 0 || stageTl > 0);',
    "  r.dataset.backdrop = backdrop;",
    '  if (backdropActive) r.dataset.backdropActive = "true"; else delete r.dataset.backdropActive;',
    '  r.style.setProperty("--tl", String(effNative ? effectiveGlass / 100 : 0));',
    '  r.style.setProperty("--glass-surface", String(surfaceGlass));',
    '  r.style.setProperty("--stage-tl", String(stageTl));',
    '  r.style.setProperty("--stage-scale", String(stageScale));',
    '  if (surfaceGlass <= 0) r.dataset.glass = "off"; else delete r.dataset.glass;',
    '  if (stageTl <= 0) r.dataset.stageGlass = "off"; else delete r.dataset.stageGlass;',
    '  r.style.setProperty("--css-zoom", String(zoom));',
    "  if (zoom !== 1) r.style.zoom = String(zoom);",
    '  const sysTags = Array.isArray(navigator.languages) && navigator.languages.length ? navigator.languages : [navigator.language || "en"];',
    '  let negotiated = "en";',
    "  for (const tag of sysTags) {",
    '    const low = String(tag || "").split(/[.@]/, 1)[0].replace(/_/g, "-").toLowerCase();',
    '    const parts = low.split("-");',
    "    const p0 = parts[0];",
    '    if (p0 === "zh") { negotiated = (parts.includes("hant") || parts.includes("tw") || parts.includes("hk") || parts.includes("mo")) ? "zh-TW" : "zh-CN"; break; }',
    '    if (p0 === "en") { negotiated = "en"; break; }',
    '    if (p0 === "ja" || p0 === "jp") { negotiated = "ja"; break; }',
    '    if (p0 === "ko" || p0 === "kr") { negotiated = "ko"; break; }',
    '    if (p0 === "es") { negotiated = "es"; break; }',
    '    if (p0 === "fr") { negotiated = "fr"; break; }',
    '    if (p0 === "de") { negotiated = "de"; break; }',
    '    if (p0 === "pt") { negotiated = "pt-BR"; break; }',
    '    if (p0 === "ru") { negotiated = "ru"; break; }',
    "  }",
    "  r.lang = locale || negotiated;",
    '  r.dir = "ltr";',
    "  let surfaceColor = themes[effectiveTheme][resolved];",
    "  let sidebarColor = sidebars[effectiveTheme][resolved];",
    `  const launchInks = ${JSON.stringify(launchInks)};`,
    "  let launchInk = launchInks[effectiveTheme][resolved];",
    '  const activeCustomId = resolved === "dark" && darkTheme ? darkCustomThemeId : customThemeId;',
    "  if (activeCustomId) {",
    "    try {",
    '      const rawCustom = localStorage.getItem("ramulus.custom-theme.boot.v1");',
    "      if (rawCustom) {",
    "        const ct = JSON.parse(rawCustom);",
    "        const entry = ct && ct.version === 1 ? ct[resolved] : null;",
    '        if (entry && typeof entry.surface === "string" && typeof ct.css === "string" && ct.css) {',
    '          let st = document.getElementById("ramulus-custom-theme");',
    "          if (!st) {",
    '            st = document.createElement("style");',
    '            st.id = "ramulus-custom-theme";',
    "            document.head && document.head.appendChild(st);",
    "          }",
    "          st.textContent = ct.css;",
    '          r.dataset.customTheme = "true";',
    '          if (entry.isAchromaticAccent) r.dataset.accentMono = "true";',
    "          surfaceColor = entry.surface;",
    '          if (typeof entry.sidebar === "string") sidebarColor = entry.sidebar;',
    '          if (typeof entry.brandMarkBg === "string") launchInk = entry.brandMarkBg;',
    "        }",
    "      }",
    "    } catch {}",
    "  }",
    '  r.style.setProperty("--launch-surface", surfaceColor);',
    '  r.style.setProperty("--launch-ink", launchInk);',
    "  const chromeColor = isMobileVp ? surfaceColor : sidebarColor;",
    '  const scheme = resolved === "dark" ? "dark" : "only light";',
    "  r.style.colorScheme = scheme;",
    "  const cs = document.querySelector('meta[name=\"color-scheme\"]');",
    '  if (cs && cs.name === "color-scheme") cs.content = scheme;',
    '  const tcs = typeof document.querySelectorAll === "function" ? document.querySelectorAll(\'meta[name="theme-color"]\') : [];',
    "  if (tcs.length) {",
    "    for (let i = 0; i < tcs.length; i++) tcs[i].content = chromeColor;",
    "  } else {",
    "    const tc = document.querySelector('meta[name=\"theme-color\"]');",
    "    if (tc) tc.content = chromeColor;",
    "  }",
    "  if (!nativeTl) r.style.backgroundColor = chromeColor;",
    "})();",
  ].join("\n");
}
