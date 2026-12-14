// Dedicated borderless Companion empty emblem and architectural awakening studio artwork.
// Uses Workbench semantic CSS tokens exclusively with zero opaque backing box so it blends
// natively across all 6 Light & Dark palettes and translucent surfaces.
import { useId } from "react";

const COMPANION_SILHOUETTE_PATH =
  "M 50 28 C 43 28, 37.5 16.5, 29.2 17.8 C 22.8 18.8, 21.4 28.4, 24 38.2 C 19.6 43.4, 18 50, 18 56.6 C 18 72.4, 31.8 82, 50 82 C 68.2 82, 82 72.4, 82 56.6 C 82 50, 80.4 43.4, 76 38.2 C 78.6 28.4, 77.2 18.8, 70.8 17.8 C 62.5 16.5, 57 28, 50 28 Z";

/**
 * Dedicated borderless sleeping/awakening companion mark echoing the sculpted porcelain Ramulus spirit.
 * Clean translucent wash + architectural contour + peaceful resting eyes + minimal hallmark crest.
 */
export function CompanionEmptyEmblem({
  size = 56,
  glow = false,
  className = "",
}: {
  size?: number;
  glow?: boolean;
  className?: string;
}) {
  const uid = `pe${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  return (
    <svg
      className={`companion-empty-emblem${glow ? " has-glow" : ""}${className ? ` ${className}` : ""}`}
      viewBox="0 0 100 100"
      width={size}
      height={size}
      fill="none"
      aria-hidden="true"
      focusable="false"
    >
      <defs>
        <linearGradient id={`${uid}-body`} x1="20%" y1="14%" x2="82%" y2="88%">
          <stop offset="0%" stopColor="var(--brand-accent)" stopOpacity="0.14" />
          <stop offset="56%" stopColor="var(--brand-accent)" stopOpacity="0.07" />
          <stop offset="100%" stopColor="var(--brand-accent)" stopOpacity="0.025" />
        </linearGradient>
        <linearGradient id={`${uid}-stroke`} x1="18%" y1="12%" x2="82%" y2="90%">
          <stop offset="0%" stopColor="var(--brand-accent)" stopOpacity="0.88" />
          <stop offset="100%" stopColor="var(--brand-accent)" stopOpacity="0.58" />
        </linearGradient>
      </defs>

      <path d={COMPANION_SILHOUETTE_PATH} fill={`url(#${uid}-body)`} />
      <path
        d={COMPANION_SILHOUETTE_PATH}
        stroke={`url(#${uid}-stroke)`}
        strokeWidth="2.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />

      {/* Sculpted inner ear lines */}
      <path
        d="M 29.2 25.5 C 27 27.6, 27.2 32.2, 29 35"
        stroke="var(--brand-accent)"
        strokeOpacity="0.32"
        strokeWidth="2.1"
        strokeLinecap="round"
      />
      <path
        d="M 70.8 25.5 C 73 27.6, 72.8 32.2, 71 35"
        stroke="var(--brand-accent)"
        strokeOpacity="0.32"
        strokeWidth="2.1"
        strokeLinecap="round"
      />

      {/* Minimal forehead hallmark diamond */}
      <path
        d="M 50 36 C 51.8 39 51.8 42 50 44 C 48.2 42 48.2 39 50 36 Z"
        fill="var(--brand-accent)"
        fillOpacity="0.48"
      />

      {/* Peaceful resting crescent eyes & serene smile */}
      <path
        d="M 35 55 C 36.8 52.4, 40.4 52.4, 42.2 55"
        stroke="var(--brand-accent)"
        strokeWidth="2.8"
        strokeLinecap="round"
      />
      <path
        d="M 57.8 55 C 59.6 52.4, 63.2 52.4, 65 55"
        stroke="var(--brand-accent)"
        strokeWidth="2.8"
        strokeLinecap="round"
      />
      <path
        d="M 45.6 63.8 C 47.6 66, 52.4 66, 54.4 63.8"
        stroke="var(--brand-accent)"
        strokeOpacity="0.82"
        strokeWidth="2.4"
        strokeLinecap="round"
      />
    </svg>
  );
}
