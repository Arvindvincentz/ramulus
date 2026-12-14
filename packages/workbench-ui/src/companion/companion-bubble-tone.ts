// Pure WCAG-verified soft-tinted user-bubble palette derivation from a Companion's resolved colorway.
// Chromatic Companions (Shiba ginger, Moss green, Lumi indigo, etc.) tint the user bubble with an airy,
// luminous wash of their own coat and harmonized high-contrast ink (>= 8:1 WCAG AAA in Light and
// >= 7.5:1 in Dark). Achromatic / porcelain Companions (Ramulus Alabaster, Obsidian, Snowy Owl, Arctic
// Fox, etc.) return `null` so CSS seamlessly uses the active Ramulus theme's curated bubble tokens.
import type { CompanionColorPalette } from "@ramulus/companion";

export interface CompanionBubbleModeTokens {
  /** Airy soft-tinted bubble fill. */
  bg: string;
  /** High-contrast harmonized text ink against `bg`. */
  ink: string;
  /** Whisper-subtle tinted inner contour keeping bubble edges crisp on any surface or backdrop. */
  border: string;
  /** Balanced mid-tone accent for quote bars, author labels, and subtle interactive highlights. */
  accent: string;
}

export interface CompanionBubbleTone {
  /** Soft sunlit pastel palette for Light appearance. */
  light: CompanionBubbleModeTokens;
  /** Calm low-glare tinted surface palette for Dark appearance. */
  dark: CompanionBubbleModeTokens;
}

function parseHex(hex: string): [number, number, number] | null {
  const m = /^#([0-9a-fA-F]{6})$/.exec(hex.trim());
  const raw = m?.[1];
  if (!raw) return null;
  const n = Number.parseInt(raw, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function toHex(r: number, g: number, b: number): string {
  const clamp = (v: number) =>
    Math.max(0, Math.min(255, Math.round(v)))
      .toString(16)
      .padStart(2, "0");
  return `#${clamp(r)}${clamp(g)}${clamp(b)}`;
}

function clamp01(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  let h = 0;
  let s = 0;
  const l = (max + min) / 2;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (max === rn) h = (gn - bn) / d + (gn < bn ? 6 : 0);
    else if (max === gn) h = (bn - rn) / d + 2;
    else h = (rn - gn) / d + 4;
    h *= 60;
  }
  return [h, s, l];
}

function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  const hn = ((h % 360) + 360) % 360;
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((hn / 60) % 2) - 1));
  const m = l - c / 2;
  let r = 0;
  let g = 0;
  let b = 0;
  if (hn < 60) [r, g, b] = [c, x, 0];
  else if (hn < 120) [r, g, b] = [x, c, 0];
  else if (hn < 180) [r, g, b] = [0, c, x];
  else if (hn < 240) [r, g, b] = [0, x, c];
  else if (hn < 300) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  return [Math.round((r + m) * 255), Math.round((g + m) * 255), Math.round((b + m) * 255)];
}

function hslHex(h: number, s: number, l: number): string {
  const [r, g, b] = hslToRgb(h, s, l);
  return toHex(r, g, b);
}

function relativeLuminance(r: number, g: number, b: number): number {
  const lin = (v: number) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

/** WCAG 2.1 contrast ratio between two #rrggbb colors. */
export function contrastRatio(hexA: string, hexB: string): number {
  const a = parseHex(hexA);
  const b = parseHex(hexB);
  if (!a || !b) return 1;
  const la = relativeLuminance(a[0], a[1], a[2]);
  const lb = relativeLuminance(b[0], b[1], b[2]);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/** Relative luminance of a #rrggbb color (0 = black, 1 = white). */
export function hexLuminance(hex: string): number {
  const rgb = parseHex(hex);
  if (!rgb) return 0;
  return relativeLuminance(rgb[0], rgb[1], rgb[2]);
}

function solveDarkerInk(hue: number, sat: number, bgHex: string, minContrast: number, maxL: number): string {
  let lo = 0.06;
  let hi = maxL;
  for (let i = 0; i < 16; i++) {
    const mid = (lo + hi) / 2;
    const candidate = hslHex(hue, sat, mid);
    if (contrastRatio(candidate, bgHex) >= minContrast) lo = mid;
    else hi = mid;
  }
  return hslHex(hue, sat, lo);
}

function solveLighterInk(hue: number, sat: number, bgHex: string, minContrast: number, minL: number): string {
  let lo = minL;
  let hi = 0.98;
  for (let i = 0; i < 16; i++) {
    const mid = (lo + hi) / 2;
    const candidate = hslHex(hue, sat, mid);
    if (contrastRatio(candidate, bgHex) >= minContrast) hi = mid;
    else lo = mid;
  }
  return hslHex(hue, sat, hi);
}

/**
 * Derives soft, luminous, WCAG-verified user-bubble palettes from a Companion's colorway, or `null`
 * for neutral/porcelain colorways so the stream uses Ramulus's active theme bubble tokens.
 */
export function resolveCompanionBubbleTone(
  palette: Pick<CompanionColorPalette, "coat" | "accent">,
): CompanionBubbleTone | null {
  const coatRgb = parseHex(palette.coat);
  const accentRgb = parseHex(palette.accent);
  if (!coatRgb) return null;

  const [hc, sc, lc] = rgbToHsl(coatRgb[0], coatRgb[1], coatRgb[2]);
  const [ha, sa, la] = accentRgb ? rgbToHsl(accentRgb[0], accentRgb[1], accentRgb[2]) : [0, 0, 0.5];
  const coatChroma = sc * (1 - Math.abs(2 * lc - 1));
  const accentChroma = sa * (1 - Math.abs(2 * la - 1));

  let hue: number;
  let rawSat: number;
  if (coatChroma >= 0.14) {
    hue = hc;
    rawSat = sc;
  } else if (accentChroma >= 0.18 && la <= 0.76) {
    // Only use accent when it's a real glaze/marking, not a pale inner-ear/blush highlight.
    hue = ha;
    rawSat = sa;
  } else {
    return null;
  }

  // Light mode: sunlit editorial pastel wash — airy, gentle, clearly warm/tinted yet never dark or heavy.
  const isWarmGold = hue >= 15 && hue <= 75;
  const lightSat = isWarmGold ? clamp01(rawSat * 0.78, 0.42, 0.6) : clamp01(rawSat * 0.72, 0.34, 0.52);
  const lightL = isWarmGold ? 0.922 : 0.926;
  const lightBg = hslHex(hue, lightSat, lightL);
  const lightBorder = hslHex(hue, clamp01(lightSat * 0.82, 0.24, 0.46), lightL - 0.068);
  const lightInkSat = clamp01(lightSat * 0.48, 0.16, 0.28);
  const lightInk = solveDarkerInk(hue, lightInkSat, lightBg, 9.0, 0.22);
  const lightAccentSat = clamp01(rawSat * 0.8, 0.36, 0.54);
  const lightAccent = solveDarkerInk(hue, lightAccentSat, "#ffffff", 4.6, 0.44);

  // Dark mode: calm low-glare tinted surface lifted softly from dark stages, paired with crisp warm/cool off-white ink.
  const isCoolDeep = hue >= 195 && hue <= 290;
  const darkSat = clamp01(rawSat * 0.42, 0.2, 0.34);
  const darkL = isCoolDeep ? 0.255 : 0.235;
  const darkBg = hslHex(hue, darkSat, darkL);
  const darkBorder = hslHex(hue, clamp01(darkSat * 0.92, 0.18, 0.34), darkL + 0.105);
  const darkInkSat = clamp01(darkSat * 0.65, 0.12, 0.24);
  const darkInk = solveLighterInk(hue, darkInkSat, darkBg, 8.5, 0.93);
  const darkAccent = hslHex(hue, clamp01(rawSat * 0.72, 0.38, 0.6), 0.74);

  return {
    light: {
      bg: lightBg,
      ink: lightInk,
      border: lightBorder,
      accent: lightAccent,
    },
    dark: {
      bg: darkBg,
      ink: darkInk,
      border: darkBorder,
      accent: darkAccent,
    },
  };
}
