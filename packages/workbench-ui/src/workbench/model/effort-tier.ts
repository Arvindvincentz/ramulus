// Semantic visual tier mapping for native reasoning-effort values.
// Native effort IDs vary across executors (Codex, Claude Code, Pi, OpenCode and routed models),
// so known IDs map to canonical visual tiers and unrecognized IDs distribute smoothly by scale position.

export type EffortTier = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

const EFFORT_TIERS: readonly EffortTier[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

const ACTIVE_SCALE: readonly EffortTier[] = ["minimal", "low", "medium", "high", "xhigh", "max"];

const TIER_BY_ALIAS: Record<string, EffortTier> = {
  off: "off",
  none: "off",
  disabled: "off",
  "0": "off",
  minimal: "minimal",
  min: "minimal",
  tiny: "minimal",
  lowest: "minimal",
  low: "low",
  light: "low",
  quick: "low",
  brief: "low",
  medium: "medium",
  med: "medium",
  mid: "medium",
  normal: "medium",
  standard: "medium",
  balanced: "medium",
  default: "medium",
  auto: "medium",
  on: "high",
  thinking: "high",
  enabled: "high",
  high: "high",
  deep: "high",
  strong: "high",
  heavy: "high",
  xhigh: "xhigh",
  extra_high: "xhigh",
  very_high: "xhigh",
  higher: "xhigh",
  extended: "xhigh",
  max: "max",
  maximum: "max",
  ultra: "max",
  extreme: "max",
  peak: "max",
  highest: "max",
  full: "max",
};

const COMPACT_EN: Record<string, string> = {
  default: "Def",
  auto: "Auto",
  minimal: "Min",
  medium: "Med",
  xhigh: "XHigh",
  extra_high: "XHigh",
  very_high: "XHigh",
  maximum: "Max",
};

function normalizeId(effortId: string | null | undefined): string {
  return (effortId ?? "")
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
}

/** Resolves any native reasoning-effort value into one of the 7 perceptual visual tiers. */
export function resolveEffortTier(effortId: string | null | undefined, index = 0, total = 1): EffortTier {
  const key = normalizeId(effortId);
  const exact = key ? TIER_BY_ALIAS[key] : undefined;
  if (exact) return exact;
  if (key.endsWith("_fast")) {
    const base = TIER_BY_ALIAS[key.slice(0, -5)];
    if (base) return base;
  }
  if (total <= 1) return "medium";
  const clamped = Math.min(Math.max(0, index), total - 1);
  const pos = Math.round((clamped / (total - 1)) * (ACTIVE_SCALE.length - 1));
  return ACTIVE_SCALE[pos] ?? "medium";
}

/** Numeric intensity level (0..6) for driving indicator bars and kinetic intensity. */
export function effortTierLevel(tier: EffortTier): number {
  return EFFORT_TIERS.indexOf(tier);
}

/** Short form for narrow composer chips. The picker always shows the full label. */
export function effortCompactLabel(fullLabel: string, effortId: string): string {
  const key = normalizeId(effortId);
  if (key.endsWith("_fast")) {
    const baseKey = key.slice(0, -5);
    const stripped = fullLabel.replace(/\s*fast$/i, "").trim();
    const baseCompact = stripped.length <= 5 ? stripped : (COMPACT_EN[baseKey] ?? stripped);
    return `${baseCompact}⚡`;
  }
  if (fullLabel.length <= 5) return fullLabel;
  return COMPACT_EN[key] ?? fullLabel;
}
