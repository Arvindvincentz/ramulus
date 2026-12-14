// OKLCH procedural custom theme engine, WCAG contrast auditing, share codec, and zero-FOUC boot cache.
// Pure TypeScript with zero React or DOM coupling (except tiny guarded boot-cache helpers).

import type { BootAppearance, BootPalette } from "../theme-chrome.ts";

export const CUSTOM_THEME_SLOT_KEYS = [
  "surface",
  "sidebar",
  "raised",
  "text",
  "border",
  "accent",
  "userMessage",
] as const;

export type CustomThemeSlotKey = (typeof CUSTOM_THEME_SLOT_KEYS)[number];

export type CustomThemeSlotOverrides = Partial<Record<CustomThemeSlotKey, string>>;

export interface CustomThemeVariant {
  /** Base surface / tint seed hex (`#rrggbb`). */
  base: string;
  /** Primary accent seed hex (`#rrggbb`). */
  accent: string;
  /** Separation & contrast strength `0..100` (default `50`). */
  contrast: number;
  /** Optional explicit hex overrides for individual UI slots. */
  overrides?: CustomThemeSlotOverrides;
}

export interface CustomThemePreset {
  id: string;
  name: string;
  light: CustomThemeVariant;
  dark: CustomThemeVariant;
  updatedAt: number;
}

export interface DerivedCustomThemeTokens {
  surface: string;
  raised: string;
  inset: string;
  sidebar: string;
  rail: string;
  codeSurface: string;
  text: string;
  secondary: string;
  textDim: string;
  link: string;
  border: string;
  selection: string;
  selectionText: string;
  button: string;
  buttonText: string;
  focus: string;
  brandAccent: string;
  brandMarkBg: string;
  brandMarkFg: string;
  tokenMention: string;
  tokenCommand: string;
  tokenSkill: string;
  tokenAgent: string;
  surfaceUserMessage: string;
  companionUserThemeBg: string;
  companionUserThemeInk: string;
  companionUserThemeBorder: string;
  companionUserThemeAccent: string;
  compAgentAccent: string;
  statusRunning: string;
  statusAttention: string;
  statusAccepted: string;
  statusError: string;
  diffAdded: string;
  diffRemoved: string;
  diffAddedText: string;
  diffRemovedText: string;
  /** True when the effective accent is near-achromatic so links keep persistent underlines. */
  isAchromaticAccent: boolean;
}

export interface CustomThemeContrastAudit {
  textOnSurface: number;
  textOnSidebar: number;
  accentOnSurface: number;
  buttonTextOnButton: number;
  grade: "AAA" | "AA" | "warn";
  issues: ("text" | "sidebar" | "accent" | "button")[];
}

export interface CustomThemeBootEntry {
  surface: string;
  sidebar: string;
  brandMarkBg: string;
  brandMarkFg: string;
  isAchromaticAccent: boolean;
}

export interface CustomThemeBootCache {
  version: 1;
  light?: CustomThemeBootEntry;
  dark?: CustomThemeBootEntry;
  css: string;
}

export const CUSTOM_THEME_MAX_COUNT = 24;
export const CUSTOM_THEME_CODE_PREFIX = "ramulus-theme:v1:";
export const CUSTOM_THEME_BOOT_CACHE_KEY = "ramulus.custom-theme.boot.v1";
export const CUSTOM_THEME_STYLE_ID = "ramulus-custom-theme";

const HEX_RE = /^#[0-9a-fA-F]{6}$/;
const SHORT_HEX_RE = /^#[0-9a-fA-F]{3}$/;
const ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/** Curated built-in seed anchors corresponding to Ramulus's 6 palettes. */
export const PALETTE_SEED_ANCHORS: Record<BootPalette, { light: CustomThemeVariant; dark: CustomThemeVariant }> = {
  neutral: {
    light: { base: "#ffffff", accent: "#1b1d22", contrast: 50 },
    dark: { base: "#18191e", accent: "#e4e7ee", contrast: 50 },
  },
  ramulus: {
    light: { base: "#f4f8f5", accent: "#276952", contrast: 50 },
    dark: { base: "#171d1a", accent: "#84cfa8", contrast: 50 },
  },
  paper: {
    light: { base: "#faf6ee", accent: "#8b5328", contrast: 50 },
    dark: { base: "#1c1814", accent: "#e2b77b", contrast: 50 },
  },
  rose: {
    light: { base: "#fbf4f6", accent: "#a13d56", contrast: 50 },
    dark: { base: "#1d171c", accent: "#eaa5b6", contrast: 50 },
  },
  iris: {
    light: { base: "#f6f4fb", accent: "#5e4796", contrast: 50 },
    dark: { base: "#191722", accent: "#c0adf2", contrast: 50 },
  },
  slate: {
    light: { base: "#f3f7fb", accent: "#2e5c91", contrast: 50 },
    dark: { base: "#161c25", accent: "#93bef2", contrast: 50 },
  },
};

export interface CustomThemeStarterTemplate {
  id: string;
  labelKey: "forest" | "latte" | "midnight" | "sakura" | "amber" | "graphite";
  light: CustomThemeVariant;
  dark: CustomThemeVariant;
}

/** Curated 1-click starter inspiration templates for the Custom Theme Studio. */
export const CUSTOM_THEME_STARTERS: readonly CustomThemeStarterTemplate[] = [
  {
    id: "forest",
    labelKey: "forest",
    light: { base: "#f2f7f4", accent: "#226b54", contrast: 52 },
    dark: { base: "#141d19", accent: "#78cfa0", contrast: 54 },
  },
  {
    id: "latte",
    labelKey: "latte",
    light: { base: "#fbf5ec", accent: "#94562a", contrast: 48 },
    dark: { base: "#1d1814", accent: "#e5b578", contrast: 50 },
  },
  {
    id: "midnight",
    labelKey: "midnight",
    light: { base: "#f2f6fc", accent: "#27599c", contrast: 55 },
    dark: { base: "#131926", accent: "#84b7ff", contrast: 58 },
  },
  {
    id: "sakura",
    labelKey: "sakura",
    light: { base: "#fcf3f6", accent: "#a83c63", contrast: 48 },
    dark: { base: "#1f161c", accent: "#f0a0bb", contrast: 50 },
  },
  {
    id: "amber",
    labelKey: "amber",
    light: { base: "#fbf8f0", accent: "#9a6318", contrast: 52 },
    dark: { base: "#1b1812", accent: "#ecc06e", contrast: 54 },
  },
  {
    id: "graphite",
    labelKey: "graphite",
    light: { base: "#f6f7f9", accent: "#2b2f38", contrast: 58 },
    dark: { base: "#15161a", accent: "#d8dde8", contrast: 58 },
  },
];

export const BASE_TINT_CHIPS = {
  light: ["#ffffff", "#f4f8f5", "#fbf5ec", "#fcf3f6", "#f5f3fc", "#f1f6fc", "#fbf8f0", "#f4f5f8"],
  dark: ["#18191e", "#151d19", "#1d1814", "#1f161c", "#191724", "#141a25", "#1c1913", "#121316"],
} as const;

export const ACCENT_PICKER_CHIPS = {
  light: ["#276952", "#27599c", "#5e4796", "#a83c63", "#9a5824", "#1b747a", "#3d5575", "#1b1d22"],
  dark: ["#84cfa8", "#84b7ff", "#c0adf2", "#f0a0bb", "#e5b578", "#6fd0d4", "#a8bdd6", "#e4e7ee"],
} as const;

// ---------------------------------------------------------------------------
// Low-level sRGB <-> OKLab <-> OKLCH color math + WCAG 2.1 contrast
// ---------------------------------------------------------------------------

export interface RgbColor {
  r: number; // 0..1
  g: number; // 0..1
  b: number; // 0..1
}

export interface OklabColor {
  L: number;
  a: number;
  b: number;
}

export interface OklchColor {
  L: number;
  C: number;
  H: number; // degrees 0..360
}

function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}

export function normalizeHex(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (HEX_RE.test(trimmed)) return trimmed.toLowerCase();
  if (SHORT_HEX_RE.test(trimmed)) {
    const [, r, g, b] = trimmed.toLowerCase();
    return `#${r}${r}${g}${g}${b}${b}`;
  }
  return null;
}

export function hexToRgb(hex: string): RgbColor {
  const norm = normalizeHex(hex) ?? "#18191e";
  return {
    r: Number.parseInt(norm.slice(1, 3), 16) / 255,
    g: Number.parseInt(norm.slice(3, 5), 16) / 255,
    b: Number.parseInt(norm.slice(5, 7), 16) / 255,
  };
}

export function rgbToHex({ r, g, b }: RgbColor): string {
  const toByte = (v: number) =>
    Math.round(clamp(v, 0, 1) * 255)
      .toString(16)
      .padStart(2, "0");
  return `#${toByte(r)}${toByte(g)}${toByte(b)}`;
}

function srgbToLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function linearToSrgb(c: number): number {
  return c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055;
}

export function rgbToOklab({ r, g, b }: RgbColor): OklabColor {
  const lr = srgbToLinear(r);
  const lg = srgbToLinear(g);
  const lb = srgbToLinear(b);

  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);

  return {
    L: 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    a: 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    b: 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  };
}

function oklabToLinearRgb({ L, a, b }: OklabColor): RgbColor {
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.291485548 * b;

  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;

  return {
    r: +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    g: -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    b: -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  };
}

function isInLinearGamut(rgb: RgbColor): boolean {
  const eps = 1e-4;
  return rgb.r >= -eps && rgb.r <= 1 + eps && rgb.g >= -eps && rgb.g <= 1 + eps && rgb.b >= -eps && rgb.b <= 1 + eps;
}

export function hexToOklch(hex: string): OklchColor {
  const lab = rgbToOklab(hexToRgb(hex));
  const C = Math.hypot(lab.a, lab.b);
  const rawH = (Math.atan2(lab.b, lab.a) * 180) / Math.PI;
  const H = C < 1e-5 ? 0 : (rawH + 360) % 360;
  return { L: lab.L, C, H };
}

/** Converts OKLCH to sRGB hex with smooth hue-preserving binary-search gamut mapping. */
export function oklchToHex(L: number, C: number, H: number): string {
  const safeL = clamp(L, 0, 1);
  if (safeL <= 0.0005) return "#000000";
  if (safeL >= 0.9995) return "#ffffff";
  const rad = (((H % 360) + 360) % 360) * (Math.PI / 180);
  const cosH = Math.cos(rad);
  const sinH = Math.sin(rad);

  const test = (chroma: number) => oklabToLinearRgb({ L: safeL, a: chroma * cosH, b: chroma * sinH });
  let lin = test(Math.max(0, C));
  if (!isInLinearGamut(lin)) {
    let lo = 0;
    let hi = Math.max(0, C);
    for (let i = 0; i < 16; i++) {
      const mid = (lo + hi) * 0.5;
      if (isInLinearGamut(test(mid))) {
        lo = mid;
      } else {
        hi = mid;
      }
    }
    lin = test(lo);
  }
  return rgbToHex({
    r: linearToSrgb(clamp(lin.r, 0, 1)),
    g: linearToSrgb(clamp(lin.g, 0, 1)),
    b: linearToSrgb(clamp(lin.b, 0, 1)),
  });
}

/** Blends two hex colors in perceptually uniform OKLab space (`ratio` = weight of `fg`, 0..1). */
export function mixHexOklab(fgHex: string, bgHex: string, ratio: number): string {
  const t = clamp(ratio, 0, 1);
  const a = rgbToOklab(hexToRgb(fgHex));
  const b = rgbToOklab(hexToRgb(bgHex));
  const L = b.L + (a.L - b.L) * t;
  const la = b.a + (a.a - b.a) * t;
  const lb = b.b + (a.b - b.b) * t;
  const C = Math.hypot(la, lb);
  const H = C < 1e-5 ? 0 : ((Math.atan2(lb, la) * 180) / Math.PI + 360) % 360;
  return oklchToHex(L, C, H);
}

export function relativeLuminance(hex: string): number {
  const { r, g, b } = hexToRgb(hex);
  return 0.2126 * srgbToLinear(r) + 0.7152 * srgbToLinear(g) + 0.0722 * srgbToLinear(b);
}

export function contrastRatio(hexA: string, hexB: string): number {
  const la = relativeLuminance(hexA);
  const lb = relativeLuminance(hexB);
  const [hi, lo] = la >= lb ? [la, lb] : [lb, la];
  return (hi + 0.05) / (lo + 0.05);
}

/** Nudges an OKLCH color's lightness toward light or dark until WCAG contrast against `bgHex` reaches `minCr`. */
function ensureContrastLch(lch: OklchColor, bgHex: string, minCr: number, direction: "lighter" | "darker"): string {
  const initial = oklchToHex(lch.L, lch.C, lch.H);
  if (contrastRatio(initial, bgHex) >= minCr) return initial;

  let lo = direction === "lighter" ? lch.L : 0.05;
  let hi = direction === "lighter" ? 0.99 : lch.L;
  let best = oklchToHex(direction === "lighter" ? hi : lo, lch.C, lch.H);

  for (let i = 0; i < 16; i++) {
    const mid = (lo + hi) * 0.5;
    const candidate = oklchToHex(mid, lch.C, lch.H);
    if (contrastRatio(candidate, bgHex) >= minCr) {
      best = candidate;
      if (direction === "lighter") {
        hi = mid;
      } else {
        lo = mid;
      }
    } else if (direction === "lighter") {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  return best;
}

function pickBestInkOn(bgHex: string, hue: number, chroma: number): string {
  const darkInk = oklchToHex(0.18, Math.min(chroma * 0.25, 0.022), hue);
  const lightInk = "#ffffff";
  return contrastRatio(darkInk, bgHex) >= contrastRatio(lightInk, bgHex) ? darkInk : lightInk;
}

// ---------------------------------------------------------------------------
// Procedural OKLCH Theme Derivation
// ---------------------------------------------------------------------------

/** Derives all ~37 Workbench semantic tokens from a compact `(base, accent, contrast, overrides)` variant. */
export function deriveCustomThemeTokens(
  variant: CustomThemeVariant,
  appearance: BootAppearance,
): DerivedCustomThemeTokens {
  const baseHex = normalizeHex(variant.base) ?? (appearance === "dark" ? "#18191e" : "#ffffff");
  const accentHex = normalizeHex(variant.accent) ?? (appearance === "dark" ? "#84cfa8" : "#276952");
  const contrast = clamp(Number.isFinite(variant.contrast) ? Math.round(variant.contrast) : 50, 0, 100);
  const k = (contrast - 50) / 50; // -1..+1

  const baseLch = hexToOklch(baseHex);
  const accentLch = hexToOklch(accentHex);
  const bH = baseLch.C < 0.003 ? 260 : baseLch.H;
  const aH = accentLch.C < 0.005 ? bH : accentLch.H;

  let surface: string;
  let raised: string;
  let inset: string;
  let sidebar: string;
  let border: string;
  let text: string;
  let secondary: string;
  let textDim: string;
  let button: string;
  let link: string;
  let focus: string;
  let buttonText: string;
  let brandMarkBg: string;
  let brandMarkFg: string;
  let isAchromaticAccent: boolean;

  if (appearance === "dark") {
    // Tame dark base chroma so obsidian surfaces stay calm, warm/cool tinted without neon glare.
    const cSurface = baseLch.C <= 0.028 ? baseLch.C : 0.018 + Math.min(baseLch.C - 0.028, 0.06) * 0.26;
    const rawL = baseLch.L <= 0.48 ? clamp(baseLch.L, 0.175, 0.265) : 0.215;
    const sL = clamp(rawL - k * 0.016, 0.165, 0.275);
    const step = 0.025 + k * 0.008;

    inset = oklchToHex(Math.max(0.125, sL - step * 1.4), cSurface * 0.85, bH);
    sidebar = oklchToHex(Math.max(0.145, sL - step * 0.82), cSurface * 0.92, bH);
    surface = oklchToHex(sL, cSurface, bH);
    raised = oklchToHex(Math.min(0.35, sL + step * 1.25), cSurface * 1.06, bH);
    border = oklchToHex(Math.min(0.46, sL + 0.088 + k * 0.036), Math.min(cSurface * 1.2, 0.034), bH);

    const textChroma = Math.min(cSurface * 0.45, 0.014);
    text = ensureContrastLch(
      { L: clamp(0.945 + k * 0.032, 0.88, 0.988), C: textChroma, H: bH },
      surface,
      k < 0 ? 9.5 : 12.0,
      "lighter",
    );
    secondary = ensureContrastLch(
      { L: clamp(0.735 + k * 0.042, 0.67, 0.81), C: Math.min(cSurface * 0.85, 0.024), H: bH },
      surface,
      5.2,
      "lighter",
    );
    textDim = ensureContrastLch(
      { L: clamp(0.665 + k * 0.034, 0.6, 0.74), C: Math.min(cSurface * 0.78, 0.022), H: bH },
      surface,
      4.55,
      "lighter",
    );

    isAchromaticAccent = accentLch.C < 0.02;
    if (isAchromaticAccent) {
      button = ensureContrastLch(
        { L: clamp(0.91 + k * 0.03, 0.84, 0.96), C: Math.min(accentLch.C, 0.012), H: bH },
        surface,
        10.0,
        "lighter",
      );
      link = ensureContrastLch(
        { L: clamp(0.86 + k * 0.03, 0.79, 0.92), C: Math.min(accentLch.C, 0.014), H: bH },
        surface,
        8.0,
        "lighter",
      );
      focus = oklchToHex(0.81, Math.min(accentLch.C, 0.016), bH);
      buttonText = pickBestInkOn(button, bH, 0.01);
      brandMarkBg = link;
      brandMarkFg = buttonText;
    } else {
      const targetAccentL =
        accentLch.L >= 0.68 && accentLch.L <= 0.86 ? accentLch.L : clamp(0.76 + (accentLch.L - 0.55) * 0.2, 0.72, 0.84);
      const targetAccentC = clamp(accentLch.C, 0.055, 0.145);
      button = ensureContrastLch({ L: targetAccentL, C: targetAccentC, H: aH }, surface, 5.2, "lighter");
      link = button;
      focus = button;
      buttonText = pickBestInkOn(button, aH, targetAccentC);
      brandMarkBg = button;
      brandMarkFg = buttonText;
    }
  } else {
    // Light mode: crisp porcelain / warm paper surfaces with strict elevation ladder inset < sidebar < surface <= raised.
    const cSurface = baseLch.C <= 0.016 ? baseLch.C : 0.008 + Math.min(baseLch.C - 0.016, 0.06) * 0.16;
    const rawL = baseLch.L >= 0.88 ? clamp(baseLch.L, 0.968, 1.0) : 0.988;
    const sL = clamp(rawL + k * 0.006, 0.968, 1.0);
    const step = 0.021 + k * 0.007;

    surface = oklchToHex(sL, cSurface, bH);
    raised = oklchToHex(Math.min(1.0, sL + 0.014), cSurface * 0.3, bH);
    sidebar = oklchToHex(Math.max(0.915, sL - step * 1.15), Math.min(cSurface * 1.45, 0.02), bH);
    inset = oklchToHex(Math.max(0.885, sL - step * 2.1), Math.min(cSurface * 1.75, 0.024), bH);
    border = oklchToHex(Math.max(0.77, sL - 0.095 - k * 0.042), Math.min(cSurface * 1.9, 0.026), bH);

    const textChroma = Math.min(cSurface * 1.1, 0.022);
    text = ensureContrastLch(
      { L: clamp(0.24 - k * 0.036, 0.165, 0.295), C: textChroma, H: bH },
      surface,
      k < 0 ? 10.0 : 12.5,
      "darker",
    );
    secondary = ensureContrastLch(
      { L: clamp(0.47 - k * 0.036, 0.4, 0.525), C: Math.min(cSurface * 1.35, 0.026), H: bH },
      surface,
      5.3,
      "darker",
    );
    textDim = ensureContrastLch(
      { L: clamp(0.525 - k * 0.03, 0.455, 0.568), C: Math.min(cSurface * 1.2, 0.024), H: bH },
      surface,
      4.55,
      "darker",
    );

    isAchromaticAccent = accentLch.C < 0.02;
    if (isAchromaticAccent) {
      button = ensureContrastLch(
        { L: clamp(0.23 - k * 0.03, 0.16, 0.28), C: Math.min(accentLch.C, 0.01), H: bH },
        surface,
        11.0,
        "darker",
      );
      link = ensureContrastLch(
        { L: clamp(0.32 - k * 0.03, 0.25, 0.37), C: Math.min(accentLch.C, 0.012), H: bH },
        surface,
        8.0,
        "darker",
      );
      focus = oklchToHex(0.38, Math.min(accentLch.C, 0.012), bH);
      buttonText = "#ffffff";
      brandMarkBg = link;
      brandMarkFg = surface;
    } else {
      const targetAccentL =
        accentLch.L >= 0.34 && accentLch.L <= 0.54
          ? accentLch.L
          : clamp(0.46 - (0.55 - accentLch.L) * 0.15, 0.38, 0.52);
      const targetAccentC = clamp(accentLch.C, 0.06, 0.175);
      button = ensureContrastLch({ L: targetAccentL, C: targetAccentC, H: aH }, surface, 4.6, "darker");
      link = button;
      focus = button;
      buttonText = pickBestInkOn(button, aH, targetAccentC);
      brandMarkBg = button;
      brandMarkFg = surface;
    }
  }

  // Apply explicit per-slot overrides cleanly while preserving cohesive derived neighbors.
  const ov = variant.overrides;
  const ovSurface = normalizeHex(ov?.surface);
  const ovSidebar = normalizeHex(ov?.sidebar);
  const ovRaised = normalizeHex(ov?.raised);
  const ovText = normalizeHex(ov?.text);
  const ovBorder = normalizeHex(ov?.border);
  const ovAccent = normalizeHex(ov?.accent);
  const ovUserMessage = normalizeHex(ov?.userMessage);

  if (ovSurface) surface = ovSurface;
  if (ovSidebar) sidebar = ovSidebar;
  if (ovRaised) raised = ovRaised;
  if (ovBorder) border = ovBorder;
  if (ovText) {
    text = ovText;
    secondary = mixHexOklab(ovText, surface, 0.68);
    textDim = mixHexOklab(ovText, surface, 0.57);
  }
  if (ovAccent) {
    const ovLch = hexToOklch(ovAccent);
    isAchromaticAccent = ovLch.C < 0.02;
    button = ovAccent;
    link = ovAccent;
    focus = ovAccent;
    buttonText = pickBestInkOn(ovAccent, ovLch.H, ovLch.C);
    brandMarkBg = ovAccent;
    brandMarkFg = appearance === "light" ? surface : buttonText;
  }

  const brandAccent = link;
  const rail = sidebar;
  const codeSurface = inset;
  const selectionText = text;
  const selection = isAchromaticAccent
    ? mixHexOklab(text, surface, appearance === "dark" ? 0.1 : 0.075)
    : mixHexOklab(brandAccent, surface, appearance === "dark" ? 0.22 : 0.13);
  const surfaceUserMessage =
    ovUserMessage ??
    (isAchromaticAccent
      ? mixHexOklab(text, surface, appearance === "dark" ? 0.07 : 0.055)
      : mixHexOklab(brandAccent, surface, appearance === "dark" ? 0.15 : 0.1));
  const companionUserThemeBg =
    ovUserMessage ??
    (isAchromaticAccent
      ? mixHexOklab(appearance === "dark" ? "#7b93b8" : "#6c82a3", surface, appearance === "dark" ? 0.14 : 0.12)
      : mixHexOklab(brandAccent, surface, appearance === "dark" ? 0.17 : 0.12));
  const companionUserThemeInk = isAchromaticAccent
    ? text
    : mixHexOklab(brandAccent, text, appearance === "dark" ? 0.1 : 0.22);
  const companionUserThemeBorder = isAchromaticAccent
    ? border
    : mixHexOklab(brandAccent, surface, appearance === "dark" ? 0.3 : 0.22);
  const companionUserThemeAccent = isAchromaticAccent ? (appearance === "dark" ? "#a4b5cf" : "#425068") : brandAccent;

  // Semantic mention/command/skill/agent tokens
  const tokenMention = isAchromaticAccent ? (appearance === "dark" ? "#7fb8ff" : "#1d62b3") : brandAccent;
  const tokenCommand = tokenMention;
  const tokenSkill = appearance === "dark" ? "#82b7f2" : "#2e5f94";
  const tokenAgent = appearance === "dark" ? "#7dc7cf" : "#276952";
  const compAgentAccent = isAchromaticAccent ? "#276952" : button;

  // Harmonized status & diff semantics (matching Ramulus's calibrated system tokens)
  const isDark = appearance === "dark";
  return {
    surface,
    raised,
    inset,
    sidebar,
    rail,
    codeSurface,
    text,
    secondary,
    textDim,
    link,
    border,
    selection,
    selectionText,
    button,
    buttonText,
    focus,
    brandAccent,
    brandMarkBg,
    brandMarkFg,
    tokenMention,
    tokenCommand,
    tokenSkill,
    tokenAgent,
    surfaceUserMessage,
    companionUserThemeBg,
    companionUserThemeInk,
    companionUserThemeBorder,
    companionUserThemeAccent,
    compAgentAccent,
    statusRunning: isDark ? "#82b7f2" : "#2e5f94",
    statusAttention: isDark ? "#ebb36a" : "#9a5514",
    statusAccepted: isDark ? "#77d19b" : "#236c45",
    statusError: isDark ? "#f0898d" : "#b63b40",
    diffAdded: isDark ? "#182f22" : "#e6f4ea",
    diffRemoved: isDark ? "#381e22" : "#fcebe9",
    diffAddedText: isDark ? "#77d19b" : "#236c45",
    diffRemovedText: isDark ? "#f0898d" : "#b63b40",
    isAchromaticAccent,
  };
}

/** Audits WCAG contrast ratios of derived/overridden tokens for live studio feedback. */
export function auditCustomThemeContrast(tokens: DerivedCustomThemeTokens): CustomThemeContrastAudit {
  const textOnSurface = Math.round(contrastRatio(tokens.text, tokens.surface) * 10) / 10;
  const textOnSidebar = Math.round(contrastRatio(tokens.text, tokens.sidebar) * 10) / 10;
  const accentOnSurface = Math.round(contrastRatio(tokens.link, tokens.surface) * 10) / 10;
  const buttonTextOnButton = Math.round(contrastRatio(tokens.buttonText, tokens.button) * 10) / 10;

  const issues: CustomThemeContrastAudit["issues"] = [];
  if (textOnSurface < 4.5) issues.push("text");
  if (textOnSidebar < 4.5) issues.push("sidebar");
  if (accentOnSurface < 4.5) issues.push("accent");
  if (buttonTextOnButton < 4.5) issues.push("button");

  const grade: CustomThemeContrastAudit["grade"] =
    issues.length > 0
      ? "warn"
      : textOnSurface >= 7 && accentOnSurface >= 4.5 && buttonTextOnButton >= 4.5
        ? "AAA"
        : "AA";

  return { textOnSurface, textOnSidebar, accentOnSurface, buttonTextOnButton, grade, issues };
}

/** Auto-repairs low-contrast manual overrides while keeping the user's chosen hues intact. */
export function autoFixCustomThemeVariant(variant: CustomThemeVariant, appearance: BootAppearance): CustomThemeVariant {
  const tokens = deriveCustomThemeTokens(variant, appearance);
  const audit = auditCustomThemeContrast(tokens);
  if (audit.issues.length === 0) return variant;

  const nextOverrides: CustomThemeSlotOverrides = { ...(variant.overrides ?? {}) };
  const dir: "lighter" | "darker" = relativeLuminance(tokens.surface) < 0.35 ? "lighter" : "darker";

  if (audit.issues.includes("text")) {
    nextOverrides.text = ensureContrastLch(hexToOklch(nextOverrides.text ?? tokens.text), tokens.surface, 7.2, dir);
  }
  const effectiveText = nextOverrides.text ?? tokens.text;
  const effectiveSidebar = nextOverrides.sidebar ?? tokens.sidebar;
  if (audit.issues.includes("sidebar") && contrastRatio(effectiveText, effectiveSidebar) < 4.5) {
    const sbDir: "lighter" | "darker" = relativeLuminance(effectiveText) > 0.35 ? "darker" : "lighter";
    nextOverrides.sidebar = ensureContrastLch(hexToOklch(effectiveSidebar), effectiveText, 5.5, sbDir);
  }
  if (audit.issues.includes("accent")) {
    nextOverrides.accent = ensureContrastLch(hexToOklch(nextOverrides.accent ?? tokens.link), tokens.surface, 4.8, dir);
  }
  if (audit.issues.includes("button")) {
    const curBtn = nextOverrides.accent ?? tokens.button;
    const btnLch = hexToOklch(curBtn);
    const btnDir: "lighter" | "darker" = relativeLuminance(curBtn) >= 0.18 ? "lighter" : "darker";
    nextOverrides.accent = ensureContrastLch(btnLch, btnDir === "lighter" ? "#141519" : "#ffffff", 4.8, btnDir);
  }

  return {
    base: variant.base,
    accent: variant.accent,
    contrast: variant.contrast,
    ...(Object.keys(nextOverrides).length > 0 ? { overrides: nextOverrides } : {}),
  };
}

/** Synthesizes a harmonious counterpart variant in the opposite appearance (`light <-> dark`) from one seed. */
export function derivePairedVariant(source: CustomThemeVariant, targetAppearance: BootAppearance): CustomThemeVariant {
  const baseLch = hexToOklch(source.base);
  const accentLch = hexToOklch(source.accent);
  const contrast = clamp(Math.round(source.contrast), 0, 100);

  if (targetAppearance === "dark") {
    const darkBaseC = Math.min(baseLch.C * 1.15, 0.026);
    const darkBase = oklchToHex(0.215, darkBaseC, baseLch.H);
    const darkAccent =
      accentLch.C < 0.02
        ? oklchToHex(0.91, Math.min(accentLch.C, 0.012), baseLch.H)
        : oklchToHex(0.78, clamp(accentLch.C, 0.06, 0.135), accentLch.H);
    return { base: darkBase, accent: darkAccent, contrast };
  }

  const lightBaseC = Math.min(baseLch.C * 0.72, 0.014);
  const lightBase = oklchToHex(0.985, lightBaseC, baseLch.H);
  const lightAccent =
    accentLch.C < 0.02
      ? oklchToHex(0.22, Math.min(accentLch.C, 0.01), baseLch.H)
      : oklchToHex(0.46, clamp(accentLch.C * 1.15, 0.07, 0.165), accentLch.H);
  return { base: lightBase, accent: lightAccent, contrast };
}

// ---------------------------------------------------------------------------
// Preset Factories, Sanitization & Share Code Codec
// ---------------------------------------------------------------------------

let customThemeSeq = 0;

export function createCustomThemeId(): string {
  customThemeSeq += 1;
  return `ct-${Date.now().toString(36)}${customThemeSeq.toString(36)}`;
}

export function createCustomThemeFromPalette(palette: BootPalette, name: string): CustomThemePreset {
  const anchor = PALETTE_SEED_ANCHORS[palette] ?? PALETTE_SEED_ANCHORS.neutral;
  return {
    id: createCustomThemeId(),
    name: sanitizeThemeName(name),
    light: { ...anchor.light },
    dark: { ...anchor.dark },
    updatedAt: Date.now(),
  };
}

export function createCustomThemeFromStarter(template: CustomThemeStarterTemplate, name: string): CustomThemePreset {
  return {
    id: createCustomThemeId(),
    name: sanitizeThemeName(name),
    light: { ...template.light },
    dark: { ...template.dark },
    updatedAt: Date.now(),
  };
}

function sanitizeThemeName(raw: unknown, fallback = "Custom Theme"): string {
  if (typeof raw !== "string") return fallback;
  const clean = raw.replace(/\s+/g, " ").trim().slice(0, 40);
  return clean || fallback;
}

function sanitizeOverrides(raw: unknown): CustomThemeSlotOverrides | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const out: CustomThemeSlotOverrides = {};
  let count = 0;
  for (const key of CUSTOM_THEME_SLOT_KEYS) {
    const hex = normalizeHex(rec[key]);
    if (hex) {
      out[key] = hex;
      count += 1;
    }
  }
  return count > 0 ? out : undefined;
}

export function sanitizeCustomThemeVariant(
  raw: unknown,
  appearance: BootAppearance,
  fallback?: CustomThemeVariant,
): CustomThemeVariant {
  const fb = fallback ?? PALETTE_SEED_ANCHORS.neutral[appearance];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ...fb };
  const rec = raw as Record<string, unknown>;
  const base = normalizeHex(rec.base) ?? fb.base;
  const accent = normalizeHex(rec.accent) ?? fb.accent;
  const contrast =
    typeof rec.contrast === "number" && Number.isFinite(rec.contrast)
      ? clamp(Math.round(rec.contrast), 0, 100)
      : fb.contrast;
  const overrides = sanitizeOverrides(rec.overrides);
  return overrides ? { base, accent, contrast, overrides } : { base, accent, contrast };
}

export function sanitizeCustomThemePreset(raw: unknown): CustomThemePreset | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const rawId = typeof rec.id === "string" ? rec.id.trim().toLowerCase() : "";
  const id = ID_RE.test(rawId) ? rawId : createCustomThemeId();
  const name = sanitizeThemeName(rec.name, "");
  if (!name) return null;

  const hasLight = rec.light && typeof rec.light === "object" && !Array.isArray(rec.light);
  const hasDark = rec.dark && typeof rec.dark === "object" && !Array.isArray(rec.dark);
  if (!hasLight && !hasDark) return null;

  const light = hasLight
    ? sanitizeCustomThemeVariant(rec.light, "light")
    : derivePairedVariant(sanitizeCustomThemeVariant(rec.dark, "dark"), "light");
  const dark = hasDark ? sanitizeCustomThemeVariant(rec.dark, "dark") : derivePairedVariant(light, "dark");
  const updatedAt =
    typeof rec.updatedAt === "number" && Number.isFinite(rec.updatedAt) && rec.updatedAt > 0
      ? Math.floor(rec.updatedAt)
      : Date.now();

  return { id, name, light, dark, updatedAt };
}

export function sanitizeCustomThemeList(raw: unknown): CustomThemePreset[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: CustomThemePreset[] = [];
  for (const item of raw) {
    if (out.length >= CUSTOM_THEME_MAX_COUNT) break;
    const clean = sanitizeCustomThemePreset(item);
    if (!clean || seen.has(clean.id)) continue;
    seen.add(clean.id);
    out.push(clean);
  }
  return out;
}

function toBase64Url(utf8: string): string {
  const bytes = new TextEncoder().encode(utf8);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function fromBase64Url(encoded: string): string | null {
  try {
    const padded = encoded.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((encoded.length + 3) % 4);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  } catch {
    return null;
  }
}

/** Encodes a custom theme preset into a compact copy-pasteable `ramulus-theme:v1:...` share code. */
export function encodeCustomThemeCode(preset: CustomThemePreset): string {
  const payload = {
    v: 1,
    name: preset.name,
    light: preset.light,
    dark: preset.dark,
  };
  return `${CUSTOM_THEME_CODE_PREFIX}${toBase64Url(JSON.stringify(payload))}`;
}

/** Decodes either a `ramulus-theme:v1:...` share code or raw JSON into a fresh sanitized `CustomThemePreset`. */
export function decodeCustomThemeCode(rawInput: string): CustomThemePreset | null {
  const trimmed = rawInput.trim();
  if (!trimmed) return null;

  let jsonText = trimmed;
  if (trimmed.startsWith(CUSTOM_THEME_CODE_PREFIX)) {
    const decoded = fromBase64Url(trimmed.slice(CUSTOM_THEME_CODE_PREFIX.length).trim());
    if (!decoded) return null;
    jsonText = decoded;
  }

  try {
    const parsed = JSON.parse(jsonText) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const rec = parsed as Record<string, unknown>;
    const normalized = sanitizeCustomThemePreset({
      ...rec,
      id: createCustomThemeId(),
      name: typeof rec.name === "string" && rec.name.trim() ? rec.name : "Imported Theme",
      updatedAt: Date.now(),
    });
    return normalized;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// CSS Generation & Zero-FOUC Boot Cache
// ---------------------------------------------------------------------------

function tokenDeclarationsCss(t: DerivedCustomThemeTokens): string {
  return [
    `--surface:${t.surface}`,
    `--raised:${t.raised}`,
    `--inset:${t.inset}`,
    `--sidebar:${t.sidebar}`,
    `--rail:${t.rail}`,
    `--code-surface:${t.codeSurface}`,
    `--text:${t.text}`,
    `--secondary:${t.secondary}`,
    `--text-dim:${t.textDim}`,
    `--link:${t.link}`,
    `--border:${t.border}`,
    `--selection:${t.selection}`,
    `--selection-text:${t.selectionText}`,
    `--button:${t.button}`,
    `--button-text:${t.buttonText}`,
    `--focus:${t.focus}`,
    `--brand-accent:${t.brandAccent}`,
    `--brand-mark-bg:${t.brandMarkBg}`,
    `--brand-mark-fg:${t.brandMarkFg}`,
    `--token-mention:${t.tokenMention}`,
    `--token-command:${t.tokenCommand}`,
    `--token-skill:${t.tokenSkill}`,
    `--token-agent:${t.tokenAgent}`,
    `--surface-user-message:${t.surfaceUserMessage}`,
    `--companion-user-theme-bg:${t.companionUserThemeBg}`,
    `--companion-user-theme-ink:${t.companionUserThemeInk}`,
    `--companion-user-theme-border:${t.companionUserThemeBorder}`,
    `--companion-user-theme-accent:${t.companionUserThemeAccent}`,
    `--comp-agent-accent:${t.compAgentAccent}`,
    `--status-running:${t.statusRunning}`,
    `--status-attention:${t.statusAttention}`,
    `--status-accepted:${t.statusAccepted}`,
    `--status-error:${t.statusError}`,
    `--diff-added:${t.diffAdded}`,
    `--diff-removed:${t.diffRemoved}`,
    `--diff-added-text:${t.diffAddedText}`,
    `--diff-removed-text:${t.diffRemovedText}`,
  ].join(";");
}

/** Builds a scoped CSS stylesheet overriding built-in palette tokens only when `[data-custom-theme="true"]` is active. */
export function buildCustomThemeCss(
  lightTokens: DerivedCustomThemeTokens | null,
  darkTokens: DerivedCustomThemeTokens | null,
): string {
  const rules: string[] = [];
  if (lightTokens) {
    rules.push(
      `:root[data-theme][data-appearance="light"][data-custom-theme="true"]{color-scheme:only light;${tokenDeclarationsCss(lightTokens)};}`,
    );
  }
  if (darkTokens) {
    rules.push(
      `:root[data-theme][data-appearance="dark"][data-custom-theme="true"]{color-scheme:dark;${tokenDeclarationsCss(darkTokens)};}`,
    );
  }
  return rules.join("\n");
}

/** Resolves the active custom theme preset for a given appearance, honoring dual-palette pairing. */
export function resolveActiveCustomThemePreset(
  customThemes: readonly CustomThemePreset[],
  customThemeId: string | null | undefined,
  darkCustomThemeId: string | null | undefined,
  darkThemeActive: boolean,
  appearance: BootAppearance,
): CustomThemePreset | null {
  const targetId = appearance === "dark" && darkThemeActive ? darkCustomThemeId : customThemeId;
  if (!targetId) return null;
  return customThemes.find((t) => t.id === targetId) ?? null;
}

/** Writes or clears the synchronous pre-first-paint custom theme cache in localStorage. */
export function syncCustomThemeBootCache(
  lightPreset: CustomThemePreset | null,
  darkPreset: CustomThemePreset | null,
  storage?: Pick<Storage, "setItem" | "removeItem"> | null,
): CustomThemeBootCache | null {
  const target = storage ?? (typeof localStorage !== "undefined" ? localStorage : null);
  if (!lightPreset && !darkPreset) {
    try {
      target?.removeItem(CUSTOM_THEME_BOOT_CACHE_KEY);
    } catch {
      // Ignore storage failures in private browsing.
    }
    return null;
  }
  const lightTokens = lightPreset ? deriveCustomThemeTokens(lightPreset.light, "light") : null;
  const darkTokens = darkPreset ? deriveCustomThemeTokens(darkPreset.dark, "dark") : null;
  const cache: CustomThemeBootCache = {
    version: 1,
    ...(lightTokens
      ? {
          light: {
            surface: lightTokens.surface,
            sidebar: lightTokens.sidebar,
            brandMarkBg: lightTokens.brandMarkBg,
            brandMarkFg: lightTokens.brandMarkFg,
            isAchromaticAccent: lightTokens.isAchromaticAccent,
          },
        }
      : {}),
    ...(darkTokens
      ? {
          dark: {
            surface: darkTokens.surface,
            sidebar: darkTokens.sidebar,
            brandMarkBg: darkTokens.brandMarkBg,
            brandMarkFg: darkTokens.brandMarkFg,
            isAchromaticAccent: darkTokens.isAchromaticAccent,
          },
        }
      : {}),
    css: buildCustomThemeCss(lightTokens, darkTokens),
  };
  try {
    target?.setItem(CUSTOM_THEME_BOOT_CACHE_KEY, JSON.stringify(cache));
  } catch {
    // Ignore quota / privacy mode storage errors.
  }
  return cache;
}
