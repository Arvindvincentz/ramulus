// Handcrafted 17-species head-only layered SVG portraits on a clean 192×192 square canvas.
// Soft 3D glazed porcelain-plush shading, coordinated living expressions across 9 semantic poses
// and 4 eye styles, independent left/right ear rigs, and clean 2.5D depth decomposition
// (`earL` / `earR` / `head` / `face` / `eyes`) for GPU-composited puppets.

import type { CompanionColorPalette, CompanionSpeciesId } from "@ramulus/companion";
import type { CompanionEyeStyle, CompanionPoseState } from "@ramulus/core";
import type { ReactNode } from "react";
import type { CompanionAnchors } from "./accessories.tsx";

export type { CompanionPoseState };

export type SpeciesPartLayer = "all" | "earL" | "earR" | "head" | "face" | "eyes";

export interface SpeciesRigMeta {
  hasEars: boolean;
  /** Whether ears sit behind the head cranium (`back`) or drape along the cheeks (`front`). */
  earPlacement: "back" | "front";
  /** Ear animation personality (`perk` tall pointed, `lop` soft drooping, `round` plush round, `tuft` feather tuft). */
  earMotion: "perk" | "lop" | "round" | "tuft" | "none";
  /** Pivot point (in 192×192 viewBox) for left ear rotation. */
  earLPivot: readonly [number, number];
  /** Pivot point (in 192×192 viewBox) for right ear rotation. */
  earRPivot: readonly [number, number];
  /** Pivot point for subtle head tilt / breathing poise. */
  headPivot: readonly [number, number];
  /** Vertical center of eyes for compositor scaleY blink. */
  eyeY: number;
}

export const SPECIES_RIG_META: Record<CompanionSpeciesId, SpeciesRigMeta> = {
  ramulus: {
    hasEars: true,
    earPlacement: "back",
    earMotion: "perk",
    earLPivot: [66, 72],
    earRPivot: [126, 72],
    headPivot: [96, 134],
    eyeY: 110,
  },
  shiba: {
    hasEars: true,
    earPlacement: "back",
    earMotion: "perk",
    earLPivot: [62, 76],
    earRPivot: [130, 76],
    headPivot: [96, 134],
    eyeY: 111,
  },
  cat: {
    hasEars: true,
    earPlacement: "back",
    earMotion: "perk",
    earLPivot: [62, 76],
    earRPivot: [130, 76],
    headPivot: [96, 134],
    eyeY: 111,
  },
  bunny: {
    hasEars: true,
    earPlacement: "front",
    earMotion: "lop",
    earLPivot: [50, 82],
    earRPivot: [142, 82],
    headPivot: [96, 134],
    eyeY: 109,
  },
  hamster: {
    hasEars: true,
    earPlacement: "back",
    earMotion: "round",
    earLPivot: [58, 74],
    earRPivot: [134, 74],
    headPivot: [96, 136],
    eyeY: 109,
  },
  lamb: {
    hasEars: true,
    earPlacement: "back",
    earMotion: "lop",
    earLPivot: [48, 102],
    earRPivot: [144, 102],
    headPivot: [96, 136],
    eyeY: 115,
  },
  fox: {
    hasEars: true,
    earPlacement: "back",
    earMotion: "perk",
    earLPivot: [62, 76],
    earRPivot: [130, 76],
    headPivot: [96, 134],
    eyeY: 111,
  },
  redpanda: {
    hasEars: true,
    earPlacement: "back",
    earMotion: "round",
    earLPivot: [58, 76],
    earRPivot: [134, 76],
    headPivot: [96, 134],
    eyeY: 110,
  },
  bear: {
    hasEars: true,
    earPlacement: "back",
    earMotion: "round",
    earLPivot: [56, 74],
    earRPivot: [136, 74],
    headPivot: [96, 134],
    eyeY: 107,
  },
  panda: {
    hasEars: true,
    earPlacement: "back",
    earMotion: "round",
    earLPivot: [56, 74],
    earRPivot: [136, 74],
    headPivot: [96, 134],
    eyeY: 111,
  },
  koala: {
    hasEars: true,
    earPlacement: "back",
    earMotion: "round",
    earLPivot: [50, 96],
    earRPivot: [142, 96],
    headPivot: [96, 134],
    eyeY: 109,
  },
  owl: {
    hasEars: true,
    earPlacement: "back",
    earMotion: "tuft",
    earLPivot: [60, 74],
    earRPivot: [132, 74],
    headPivot: [96, 134],
    eyeY: 108,
  },
  capybara: {
    hasEars: true,
    earPlacement: "back",
    earMotion: "round",
    earLPivot: [52, 80],
    earRPivot: [140, 80],
    headPivot: [96, 136],
    eyeY: 103,
  },
  otter: {
    hasEars: true,
    earPlacement: "back",
    earMotion: "round",
    earLPivot: [48, 92],
    earRPivot: [144, 92],
    headPivot: [96, 134],
    eyeY: 104,
  },
  penguin: {
    hasEars: true,
    earPlacement: "back",
    earMotion: "tuft",
    earLPivot: [96, 62],
    earRPivot: [96, 62],
    headPivot: [96, 134],
    eyeY: 108,
  },
  seal: {
    hasEars: false,
    earPlacement: "back",
    earMotion: "none",
    earLPivot: [96, 96],
    earRPivot: [96, 96],
    headPivot: [96, 136],
    eyeY: 104,
  },
  frog: {
    hasEars: false,
    earPlacement: "back",
    earMotion: "none",
    earLPivot: [96, 96],
    earRPivot: [96, 96],
    headPivot: [96, 138],
    eyeY: 77,
  },
};

export const SPECIES_ANCHORS: Record<CompanionSpeciesId, CompanionAnchors> = {
  ramulus: {
    eyeY: 110,
    eyeDx: 22,
    eyeR: 6.8,
    topY: 60,
    headRx: 58,
    earAccX: 134,
    earAccY: 68,
    cheekX: 129,
    cheekY: 128,
  },
  shiba: { eyeY: 111, eyeDx: 23, eyeR: 6.8, topY: 60, headRx: 61, earAccX: 136, earAccY: 68, cheekX: 132, cheekY: 128 },
  cat: { eyeY: 111, eyeDx: 23, eyeR: 7, topY: 62, headRx: 59, earAccX: 136, earAccY: 70, cheekX: 131, cheekY: 128 },
  bunny: { eyeY: 109, eyeDx: 22, eyeR: 6.8, topY: 58, headRx: 56, earAccX: 136, earAccY: 74, cheekX: 128, cheekY: 126 },
  hamster: {
    eyeY: 109,
    eyeDx: 23,
    eyeR: 6.8,
    topY: 60,
    headRx: 61,
    earAccX: 138,
    earAccY: 70,
    cheekX: 134,
    cheekY: 127,
  },
  lamb: { eyeY: 115, eyeDx: 21, eyeR: 6.6, topY: 52, headRx: 58, earAccX: 140, earAccY: 78, cheekX: 128, cheekY: 132 },
  fox: { eyeY: 111, eyeDx: 23, eyeR: 6.8, topY: 60, headRx: 61, earAccX: 136, earAccY: 68, cheekX: 131, cheekY: 129 },
  redpanda: {
    eyeY: 110,
    eyeDx: 23,
    eyeR: 6.8,
    topY: 60,
    headRx: 61,
    earAccX: 138,
    earAccY: 68,
    cheekX: 132,
    cheekY: 128,
  },
  bear: { eyeY: 107, eyeDx: 23, eyeR: 6.8, topY: 59, headRx: 61, earAccX: 138, earAccY: 68, cheekX: 132, cheekY: 124 },
  panda: { eyeY: 111, eyeDx: 24, eyeR: 7, topY: 60, headRx: 61, earAccX: 138, earAccY: 68, cheekX: 133, cheekY: 130 },
  koala: { eyeY: 109, eyeDx: 27, eyeR: 6.8, topY: 63, headRx: 57, earAccX: 138, earAccY: 74, cheekX: 131, cheekY: 127 },
  owl: { eyeY: 108, eyeDx: 23, eyeR: 8.6, topY: 59, headRx: 60, earAccX: 136, earAccY: 70, cheekX: 132, cheekY: 127 },
  capybara: {
    eyeY: 103,
    eyeDx: 25,
    eyeR: 6.4,
    topY: 58,
    headRx: 61,
    earAccX: 140,
    earAccY: 74,
    cheekX: 133,
    cheekY: 122,
  },
  otter: { eyeY: 104, eyeDx: 23, eyeR: 6.8, topY: 63, headRx: 59, earAccX: 140, earAccY: 78, cheekX: 132, cheekY: 124 },
  penguin: {
    eyeY: 108,
    eyeDx: 23,
    eyeR: 6.8,
    topY: 60,
    headRx: 58,
    earAccX: 134,
    earAccY: 72,
    cheekX: 130,
    cheekY: 125,
  },
  seal: { eyeY: 104, eyeDx: 24, eyeR: 7.4, topY: 59, headRx: 60, earAccX: 134, earAccY: 72, cheekX: 132, cheekY: 123 },
  frog: {
    eyeY: 77,
    eyeDx: 29,
    eyeR: 7.6,
    topY: 66,
    headRx: 63,
    cupY: 116,
    earAccX: 145,
    earAccY: 66,
    cheekX: 137,
    cheekY: 120,
  },
};

interface FaceSpec {
  eyeY: number;
  eyeDx: number;
  eyeRx: number;
  eyeRy: number;
  mouthY: number;
  blushDx: number;
  blushY: number;
  mouthKind: "smile" | "cat" | "bunny" | "bear" | "beak" | "penguin_beak" | "capy" | "frog";
  noseY?: number;
  noseRx?: number;
  noseRy?: number;
  relaxedIdle?: boolean;
  /** High-contrast light crescents & luminous highlights for eyes sitting inside dark eye patches (e.g. Panda). */
  eyeOnDarkPatch?: boolean;
}

function FaceEyes({
  spec,
  pose,
  p,
  eyeStyle = "default",
}: {
  spec: FaceSpec;
  pose: CompanionPoseState;
  p: CompanionColorPalette;
  eyeStyle?: CompanionEyeStyle;
}) {
  const { eyeY, eyeDx, eyeRx, eyeRy, relaxedIdle, eyeOnDarkPatch } = spec;
  const lx = 96 - eyeDx;
  const rx = 96 + eyeDx;
  const strokeInk = eyeOnDarkPatch ? "#f6f7fa" : p.eye;
  const browInk = eyeOnDarkPatch ? "#e4e7ee" : p.eye;

  const renderEye = (cx: number, side: -1 | 1) => {
    // 1. Joyful happy crescent eyes on Wave / Pat
    if (pose === "wave") {
      return (
        <path
          d={`M${cx - eyeRx - 2.4} ${eyeY + 2.5} Q${cx} ${eyeY - eyeRy - 2.6} ${cx + eyeRx + 2.4} ${eyeY + 2.5}`}
          stroke={strokeInk}
          strokeWidth="3.8"
          strokeLinecap="round"
          fill="none"
        />
      );
    }

    // 2. Sparkling ecstatic celebration eyes
    if (pose === "celebrate") {
      return (
        <g>
          <path
            d={`M${cx - eyeRx - 2.6} ${eyeY + 2.8} Q${cx} ${eyeY - eyeRy - 3.2} ${cx + eyeRx + 2.6} ${eyeY + 2.8}`}
            stroke={strokeInk}
            strokeWidth="4"
            strokeLinecap="round"
            fill="none"
          />
          <circle cx={cx + side * (eyeRx + 3.2)} cy={eyeY - eyeRy + 1.5} r="2.2" fill="#f7cf68" />
        </g>
      );
    }

    // 3. Peaceful downward-curved closed eyes when sleeping
    if (pose === "sleeping") {
      return (
        <path
          d={`M${cx - eyeRx - 2} ${eyeY} Q${cx} ${eyeY + eyeRy * 0.9} ${cx + eyeRx + 2} ${eyeY}`}
          stroke={strokeInk}
          strokeWidth="3.4"
          strokeLinecap="round"
          fill="none"
          opacity="0.92"
        />
      );
    }

    // 4. Empathetic worried eyes + soft upturned inner brows on Failed
    if (pose === "failed") {
      return (
        <g>
          <path
            d={`M${cx - eyeRx - 1.5} ${eyeY - eyeRy - 2.4 + (side < 0 ? 2.6 : -0.6)} L${cx + eyeRx + 1.5} ${eyeY - eyeRy - 2.4 + (side > 0 ? 2.6 : -0.6)}`}
            stroke={browInk}
            strokeWidth="2.8"
            strokeLinecap="round"
            opacity="0.82"
          />
          <ellipse
            cx={cx}
            cy={eyeY + 1.2}
            rx={eyeRx * 0.94}
            ry={eyeRy * 0.9}
            fill={eyeOnDarkPatch ? "#16181f" : p.eye}
          />
          <circle cx={cx + 2} cy={eyeY - 1.5} r={Math.max(2.3, eyeRx * 0.4)} fill="#ffffff" />
          <circle cx={cx - 1.8} cy={eyeY + 2.8} r={Math.max(1.2, eyeRx * 0.2)} fill="#ffffff" opacity="0.72" />
          {side > 0 ? (
            <path
              d={`M${cx + eyeRx + 2.5} ${eyeY + 3.5} Q${cx + eyeRx + 7.5} ${eyeY + 11.5} ${cx + eyeRx + 2.5} ${eyeY + 14.5} Q${cx + eyeRx - 1.8} ${eyeY + 11.5} ${cx + eyeRx + 2.5} ${eyeY + 3.5} Z`}
              fill="#97cef2"
              opacity="0.92"
            />
          ) : null}
        </g>
      );
    }

    // 5. Calm half-lidded zen eyes (Capybara idle or explicit `calm` eyeStyle)
    const useCalm = eyeStyle === "calm" || (relaxedIdle && pose === "idle" && eyeStyle === "default");
    if (useCalm && pose !== "running" && pose !== "listening" && pose !== "waiting") {
      return (
        <g>
          <ellipse
            cx={cx}
            cy={eyeY + 0.8}
            rx={eyeRx + 1.2}
            ry={eyeRy * 0.62}
            fill={eyeOnDarkPatch ? "#16181f" : p.eye}
          />
          <path
            d={`M${cx - eyeRx - 2.5} ${eyeY - 2.4} Q${cx} ${eyeY - 5} ${cx + eyeRx + 2.5} ${eyeY - 2.4}`}
            stroke={eyeOnDarkPatch ? "#e4e7ee" : p.coatDark}
            strokeWidth="2.4"
            strokeLinecap="round"
            fill="none"
            opacity="0.62"
          />
          <circle cx={cx + 2} cy={eyeY - 0.8} r="2.1" fill="#ffffff" />
        </g>
      );
    }

    // 6. Living open eyes with pose-aware gaze direction & brows
    const lookDx = pose === "thinking" ? 2.6 : pose === "running" ? 1.4 : pose === "waiting" ? 1.5 : 0;
    const lookDy = pose === "thinking" ? -2.3 : pose === "waiting" ? -1.4 : pose === "listening" ? 0.8 : 0;
    const ryScale = eyeStyle === "gentle" ? 0.88 : pose === "listening" ? 1.08 : pose === "running" ? 0.96 : 1;
    const effRy = eyeRy * ryScale;

    return (
      <g>
        {/* Subtle expressive pose eyebrows */}
        {pose === "listening" ? (
          <path
            d={`M${cx - eyeRx * 0.9} ${eyeY - effRy - 4.2} Q${cx} ${eyeY - effRy - 6.8} ${cx + eyeRx * 0.9} ${eyeY - effRy - 4.2}`}
            stroke={browInk}
            strokeWidth="2.3"
            strokeLinecap="round"
            fill="none"
            opacity="0.62"
          />
        ) : pose === "waiting" ? (
          <path
            d={`M${cx - eyeRx * 0.9} ${eyeY - effRy - (side < 0 ? 4.8 : 3.2)} Q${cx} ${eyeY - effRy - (side < 0 ? 7.4 : 4.8)} ${cx + eyeRx * 0.9} ${eyeY - effRy - (side < 0 ? 4.6 : 3.2)}`}
            stroke={browInk}
            strokeWidth="2.3"
            strokeLinecap="round"
            fill="none"
            opacity="0.66"
          />
        ) : pose === "thinking" && side > 0 ? (
          <path
            d={`M${cx - eyeRx * 0.9} ${eyeY - effRy - 3.6} Q${cx} ${eyeY - effRy - 6.4} ${cx + eyeRx * 0.9} ${eyeY - effRy - 4}`}
            stroke={browInk}
            strokeWidth="2.3"
            strokeLinecap="round"
            fill="none"
            opacity="0.62"
          />
        ) : null}

        {/* Base glossy iris */}
        {eyeOnDarkPatch ? <ellipse cx={cx} cy={eyeY} rx={eyeRx + 1.1} ry={effRy + 1.1} fill="#14161c" /> : null}
        <ellipse cx={cx} cy={eyeY} rx={eyeRx} ry={effRy} fill={eyeOnDarkPatch ? "#1a1d26" : p.eye} />

        {/* Gentle upper lid arc */}
        {eyeStyle === "gentle" ? (
          <path
            d={`M${cx - eyeRx - 1.5} ${eyeY - effRy * 0.55} Q${cx} ${eyeY - effRy - 2.2} ${cx + eyeRx + 1.5} ${eyeY - effRy * 0.55}`}
            stroke={strokeInk}
            strokeWidth="2.3"
            strokeLinecap="round"
            fill="none"
            opacity="0.78"
          />
        ) : null}

        {/* Catchlights */}
        {eyeStyle === "starry" ? (
          <>
            <path
              d={`M${cx + lookDx} ${eyeY - effRy * 0.58 + lookDy} L${cx + 1.4 + lookDx} ${eyeY - effRy * 0.14 + lookDy} L${cx + 3.8 + lookDx} ${eyeY - effRy * 0.04 + lookDy} L${cx + 1.4 + lookDx} ${eyeY + 1 + lookDy} L${cx + lookDx} ${eyeY + effRy * 0.36 + lookDy} L${cx - 1.4 + lookDx} ${eyeY + 1 + lookDy} L${cx - 3.8 + lookDx} ${eyeY - effRy * 0.04 + lookDy} L${cx - 1.4 + lookDx} ${eyeY - effRy * 0.14 + lookDy} Z`}
              fill="#ffffff"
              opacity="0.95"
            />
            <circle
              cx={cx - eyeRx * 0.32 + lookDx}
              cy={eyeY + effRy * 0.44 + lookDy}
              r="1.35"
              fill="#ffffff"
              opacity="0.68"
            />
          </>
        ) : (
          <>
            <circle
              cx={cx + eyeRx * 0.28 + lookDx}
              cy={eyeY - effRy * 0.34 + lookDy}
              r={Math.max(2.3, eyeRx * (eyeOnDarkPatch ? 0.45 : 0.39))}
              fill="#ffffff"
            />
            <circle
              cx={cx - eyeRx * 0.28 + lookDx}
              cy={eyeY + effRy * 0.34 + lookDy}
              r={Math.max(1.25, eyeRx * (eyeOnDarkPatch ? 0.22 : 0.19))}
              fill="#ffffff"
              opacity={eyeOnDarkPatch ? 0.78 : 0.65}
            />
          </>
        )}
      </g>
    );
  };

  return (
    <g className="companion-svg-eyes">
      {renderEye(lx, -1)}
      {renderEye(rx, 1)}
    </g>
  );
}

function FaceBase({
  spec,
  pose,
  p,
  uid,
}: {
  spec: FaceSpec;
  pose: CompanionPoseState;
  p: CompanionColorPalette;
  uid: string;
}) {
  const { mouthY, blushDx, blushY, mouthKind, noseY, noseRx = 5, noseRy = 3.5 } = spec;
  const isHappy = pose === "wave" || pose === "celebrate";
  const isCelebrate = pose === "celebrate";

  const renderNose = () => {
    if (noseY === undefined) return null;
    if (mouthKind === "cat") {
      return (
        <path
          d={`M${96 - noseRx} ${noseY - 1.6} Q96 ${noseY - 3.4} ${96 + noseRx} ${noseY - 1.6} L96 ${noseY + noseRy} Z`}
          fill={p.nose}
        />
      );
    }
    if (mouthKind === "bunny") {
      return <ellipse cx="96" cy={noseY} rx={noseRx} ry={noseRy} fill="#e6929b" />;
    }
    return (
      <g>
        <ellipse cx="96" cy={noseY} rx={noseRx} ry={noseRy} fill={p.nose} />
        <ellipse
          cx={96 - noseRx * 0.26}
          cy={noseY - noseRy * 0.32}
          rx={Math.max(1.5, noseRx * 0.32)}
          ry={Math.max(0.9, noseRy * 0.24)}
          fill="#ffffff"
          opacity="0.34"
        />
      </g>
    );
  };

  const renderMouth = () => {
    if (mouthKind === "beak") {
      return (
        <g>
          <path
            d={`M96 ${mouthY - 8} L104.5 ${mouthY + 1} L96 ${mouthY + 9} L87.5 ${mouthY + 1} Z`}
            fill={p.nose}
            stroke="#9a6020"
            strokeOpacity="0.28"
            strokeWidth="1.2"
            strokeLinejoin="round"
          />
          <path
            d={`M91 ${mouthY + 0.5} Q96 ${mouthY + (isHappy ? 4.8 : 3.2)} 101 ${mouthY + 0.5}`}
            stroke="#8f5a22"
            strokeWidth="1.4"
            strokeLinecap="round"
            fill="none"
            opacity="0.6"
          />
          <ellipse cx="94" cy={mouthY - 3.2} rx="2.2" ry="1.2" fill="#fff7dd" opacity="0.52" />
        </g>
      );
    }

    if (mouthKind === "penguin_beak") {
      return (
        <g>
          <path
            d={`M85.5 ${mouthY - 2} C85.5 ${mouthY - 8} 106.5 ${mouthY - 8} 106.5 ${mouthY - 2} C106.5 ${mouthY + 4.5} 101 ${mouthY + 8.5} 96 ${mouthY + 8.5} C91 ${mouthY + 8.5} 85.5 ${mouthY + 4.5} 85.5 ${mouthY - 2} Z`}
            fill={p.nose}
            stroke="#b2681a"
            strokeOpacity="0.28"
            strokeWidth="1.3"
          />
          <path
            d={`M89 ${mouthY - 0.5} Q96 ${mouthY + (isHappy ? 5.2 : 3)} 103 ${mouthY - 0.5}`}
            stroke="#9c5a18"
            strokeWidth="1.5"
            strokeLinecap="round"
            fill="none"
            opacity="0.58"
          />
          <ellipse cx="93.5" cy={mouthY - 4} rx="3.4" ry="1.5" fill="#fff6d6" opacity="0.55" />
        </g>
      );
    }

    if (mouthKind === "frog") {
      return (
        <g>
          <circle cx="90.5" cy={mouthY - 12} r="1.7" fill={p.coatDark} opacity="0.65" />
          <circle cx="101.5" cy={mouthY - 12} r="1.7" fill={p.coatDark} opacity="0.65" />
          {pose === "failed" ? (
            <path
              d={`M84 ${mouthY + 5} Q96 ${mouthY - 3} 108 ${mouthY + 5}`}
              stroke={p.eye}
              strokeWidth="3.2"
              strokeLinecap="round"
              fill="none"
            />
          ) : pose === "thinking" ? (
            <ellipse cx="97.5" cy={mouthY + 2} rx="4.4" ry="3.4" fill="none" stroke={p.eye} strokeWidth="2.8" />
          ) : pose === "sleeping" ? (
            <path
              d={`M88 ${mouthY + 1} Q96 ${mouthY + 6} 104 ${mouthY + 1}`}
              stroke={p.eye}
              strokeWidth="2.8"
              strokeLinecap="round"
              fill="none"
              opacity="0.82"
            />
          ) : isCelebrate ? (
            <g>
              <path
                d={`M77 ${mouthY - 1} Q96 ${mouthY + 16} 115 ${mouthY - 1} Z`}
                fill="#ea8a8d"
                stroke={p.eye}
                strokeWidth="3"
                strokeLinejoin="round"
              />
            </g>
          ) : (
            <path
              d={
                isHappy
                  ? `M76 ${mouthY - 2} Q96 ${mouthY + 14} 116 ${mouthY - 2}`
                  : pose === "waiting"
                    ? `M84 ${mouthY + 1} Q96 ${mouthY + 7.5} 108 ${mouthY + 1}`
                    : `M79 ${mouthY} Q96 ${mouthY + 11.5} 113 ${mouthY}`
              }
              stroke={p.eye}
              strokeWidth="3.2"
              strokeLinecap="round"
              fill="none"
            />
          )}
        </g>
      );
    }

    if (pose === "failed") {
      return (
        <g>
          {renderNose()}
          <path
            d={`M88 ${mouthY + 6} Q96 ${mouthY - 1} 104 ${mouthY + 6}`}
            stroke={p.eye}
            strokeWidth="2.9"
            strokeLinecap="round"
            fill="none"
          />
        </g>
      );
    }

    if (pose === "sleeping") {
      return (
        <g>
          {renderNose()}
          <path
            d={`M91 ${mouthY + 2.5} Q96 ${mouthY + 6} 101 ${mouthY + 2.5}`}
            stroke={p.eye}
            strokeWidth="2.6"
            strokeLinecap="round"
            fill="none"
            opacity="0.8"
          />
        </g>
      );
    }

    if (pose === "thinking") {
      return (
        <g>
          {renderNose()}
          <ellipse cx="97.5" cy={mouthY + 4} rx="3.8" ry="3" fill="none" stroke={p.eye} strokeWidth="2.6" />
        </g>
      );
    }

    if (isCelebrate) {
      return (
        <g>
          {renderNose()}
          <path
            d={`M86 ${mouthY + 1} Q96 ${mouthY + 14} 106 ${mouthY + 1} Q96 ${mouthY + 4.5} 86 ${mouthY + 1} Z`}
            fill="#eb8c91"
            stroke={p.eye}
            strokeWidth="2.5"
            strokeLinejoin="round"
          />
        </g>
      );
    }

    if (mouthKind === "cat") {
      return (
        <g>
          {renderNose()}
          <path
            d={`M86 ${mouthY + 2} Q91 ${mouthY + (isHappy ? 9 : 7.5)} 96 ${mouthY + 2.2} Q101 ${mouthY + (isHappy ? 9 : 7.5)} 106 ${mouthY + 2}`}
            stroke={p.eye}
            strokeWidth="2.8"
            strokeLinecap="round"
            strokeLinejoin="round"
            fill="none"
          />
        </g>
      );
    }

    if (mouthKind === "bunny") {
      return (
        <g>
          {renderNose()}
          <path
            d={`M96 ${(noseY ?? mouthY - 5) + 3} L96 ${mouthY + 2.5} M89 ${mouthY + 5} Q92.5 ${mouthY + 7.6} 96 ${mouthY + 2.5} Q99.5 ${mouthY + 7.6} 103 ${mouthY + 5}`}
            stroke={p.eye}
            strokeWidth="2.6"
            strokeLinecap="round"
            strokeLinejoin="round"
            fill="none"
          />
        </g>
      );
    }

    if (mouthKind === "capy") {
      return (
        <g>
          {renderNose()}
          <path
            d={`M96 ${(noseY ?? mouthY - 7) + noseRy + 0.5} L96 ${mouthY + 2} M85 ${mouthY + 5} Q90.5 ${mouthY + 9} 96 ${mouthY + 2.2} Q101.5 ${mouthY + 9} 107 ${mouthY + 5}`}
            stroke={p.eye}
            strokeWidth="2.7"
            strokeLinecap="round"
            fill="none"
          />
        </g>
      );
    }

    if (mouthKind === "bear") {
      return (
        <g>
          {renderNose()}
          <path
            d={`M96 ${(noseY ?? mouthY - 6) + noseRy} L96 ${mouthY + 2.2} M87.5 ${mouthY + 3.2} Q96 ${mouthY + (isHappy ? 10 : 7.5)} 104.5 ${mouthY + 3.2}`}
            stroke={p.eye}
            strokeWidth="2.8"
            strokeLinecap="round"
            fill="none"
          />
        </g>
      );
    }

    return (
      <g>
        {renderNose()}
        <path
          d={
            isHappy
              ? `M86.5 ${mouthY} Q96 ${mouthY + 10.2} 105.5 ${mouthY}`
              : pose === "waiting"
                ? `M90 ${mouthY + 2} Q96 ${mouthY + 5.6} 102 ${mouthY + 2}`
                : pose === "listening"
                  ? `M88.5 ${mouthY + 1} Q96 ${mouthY + 7.8} 103.5 ${mouthY + 1}`
                  : `M88 ${mouthY + 1.2} Q96 ${mouthY + 7.4} 104 ${mouthY + 1.2}`
          }
          stroke={p.eye}
          strokeWidth="3"
          strokeLinecap="round"
          fill="none"
        />
      </g>
    );
  };

  return (
    <g className="companion-svg-face">
      <ellipse
        cx={96 - blushDx}
        cy={blushY}
        rx="13.5"
        ry="8.2"
        fill={`url(#${uid}-blush)`}
        opacity={isHappy ? 0.96 : pose === "sleeping" ? 0.56 : 0.78}
      />
      <ellipse
        cx={96 + blushDx}
        cy={blushY}
        rx="13.5"
        ry="8.2"
        fill={`url(#${uid}-blush)`}
        opacity={isHappy ? 0.96 : pose === "sleeping" ? 0.56 : 0.78}
      />
      {renderMouth()}
    </g>
  );
}

interface SpeciesLayers {
  earL: ReactNode;
  earR: ReactNode;
  head: ReactNode;
  face: ReactNode;
  eyes: ReactNode;
}

function buildSpeciesLayers(
  speciesId: CompanionSpeciesId,
  pose: CompanionPoseState,
  p: CompanionColorPalette,
  uid: string,
  eyeStyle: CompanionEyeStyle = "default",
): SpeciesLayers {
  const coat = `url(#${uid}-coat)`;
  const belly = `url(#${uid}-belly)`;
  const face = `url(#${uid}-face)`;
  const contour = {
    stroke: p.coatDark,
    strokeOpacity: 0.28,
    strokeWidth: 1.9,
    strokeLinejoin: "round" as const,
  };

  switch (speciesId) {
    // ── 1. Ramulus (Signature Porcelain Snow Fox) ────────────────────────────
    case "ramulus": {
      const faceSpec: FaceSpec = {
        eyeY: 110,
        eyeDx: 22,
        eyeRx: 6.2,
        eyeRy: 7.6,
        mouthY: 126,
        noseY: 120,
        noseRx: 4.5,
        noseRy: 3.1,
        blushDx: 34,
        blushY: 123,
        mouthKind: "cat",
      };
      return {
        earL: (
          <g className="companion-svg-ear-l">
            <path d="M51 94 C39 58 45 27 59 25 C73 23 85 50 88 70 Z" fill={coat} {...contour} />
            <path d="M56 81 C49 59 53 40 61 39 C69 38 77 53 79 67 Z" fill={p.earInner} />
          </g>
        ),
        earR: (
          <g className="companion-svg-ear-r">
            <path d="M141 94 C153 58 147 27 133 25 C119 23 107 50 104 70 Z" fill={coat} {...contour} />
            <path d="M136 81 C143 59 139 40 131 39 C123 38 115 53 113 67 Z" fill={p.earInner} />
          </g>
        ),
        head: (
          <g className="companion-svg-head">
            <path
              d="M96 60 C130 60 153 81 155 109 C160 119 155 130 143 136 C133 151 117 160 96 160 C75 160 59 151 49 136 C37 130 32 119 37 109 C39 81 62 60 96 60 Z"
              fill={coat}
              {...contour}
            />
            <ellipse cx="74" cy="80" rx="20" ry="9.5" transform="rotate(-18 74 80)" fill="#ffffff" opacity="0.42" />
            <ellipse cx="96" cy="122" rx="43" ry="31" fill={face} opacity="0.88" />
            <path
              d="M96 68 C100.2 74.5 100.2 81.2 96 85.4 C91.8 81.2 91.8 74.5 96 68 Z"
              fill={p.accent}
              opacity="0.74"
            />
          </g>
        ),
        face: <FaceBase spec={faceSpec} pose={pose} p={p} uid={uid} />,
        eyes: <FaceEyes spec={faceSpec} pose={pose} p={p} eyeStyle={eyeStyle} />,
      };
    }

    // ── 2. Shiba ─────────────────────────────────────────────────────────────
    case "shiba": {
      const faceSpec: FaceSpec = {
        eyeY: 111,
        eyeDx: 23,
        eyeRx: 6.4,
        eyeRy: 7.5,
        mouthY: 127,
        noseY: 120,
        noseRx: 5.4,
        noseRy: 3.6,
        blushDx: 37,
        blushY: 124,
        mouthKind: "cat",
      };
      return {
        earL: (
          <g className="companion-svg-ear-l">
            <path d="M46 92 C37 62 43 34 55 33 C67 32 80 54 84 72 Z" fill={coat} {...contour} />
            <path d="M51 84 C45 64 49 46 57 45 C65 44 73 57 76 70 Z" fill={p.earInner} />
          </g>
        ),
        earR: (
          <g className="companion-svg-ear-r">
            <path d="M146 92 C155 62 149 34 137 33 C125 32 112 54 108 72 Z" fill={coat} {...contour} />
            <path d="M141 84 C147 64 143 46 135 45 C127 44 119 57 116 70 Z" fill={p.earInner} />
          </g>
        ),
        head: (
          <g className="companion-svg-head">
            <ellipse cx="96" cy="111" rx="61" ry="51" fill={coat} {...contour} />
            <ellipse cx="74" cy="79" rx="19" ry="9" transform="rotate(-18 74 79)" fill="#ffffff" opacity="0.24" />
            <path
              d="M96 101 C106 101 112 108 122 111 C138 114 152 112 155 123 C156 142 132 162 96 162 C60 162 36 142 37 123 C40 112 54 114 70 111 C80 108 86 101 96 101 Z"
              fill={face}
            />
            <ellipse cx="96" cy="111" rx="61" ry="51" fill="none" {...contour} />
            <ellipse cx="73" cy="93" rx="6.8" ry="4.1" transform="rotate(-12 73 93)" fill={p.accent} />
            <ellipse cx="119" cy="93" rx="6.8" ry="4.1" transform="rotate(12 119 93)" fill={p.accent} />
          </g>
        ),
        face: <FaceBase spec={faceSpec} pose={pose} p={p} uid={uid} />,
        eyes: <FaceEyes spec={faceSpec} pose={pose} p={p} eyeStyle={eyeStyle} />,
      };
    }

    // ── 3. Kitten ────────────────────────────────────────────────────────────
    case "cat": {
      const faceSpec: FaceSpec = {
        eyeY: 111,
        eyeDx: 23,
        eyeRx: 6.7,
        eyeRy: 7.9,
        mouthY: 127,
        noseY: 121,
        noseRx: 4.8,
        noseRy: 3.4,
        blushDx: 36,
        blushY: 124,
        mouthKind: "cat",
      };
      return {
        earL: (
          <g className="companion-svg-ear-l">
            <path d="M45 94 C39 60 48 36 60 36 C72 36 84 56 87 72 Z" fill={coat} {...contour} />
            <path d="M51 85 C47 64 53 48 61 48 C69 48 76 60 79 71 Z" fill={p.earInner} />
          </g>
        ),
        earR: (
          <g className="companion-svg-ear-r">
            <path d="M147 94 C153 60 144 36 132 36 C120 36 108 56 105 72 Z" fill={coat} {...contour} />
            <path d="M141 85 C145 64 139 48 131 48 C123 48 116 60 113 71 Z" fill={p.earInner} />
          </g>
        ),
        head: (
          <g className="companion-svg-head">
            <ellipse cx="96" cy="112" rx="59" ry="50" fill={coat} {...contour} />
            <ellipse cx="74" cy="81" rx="18" ry="8.5" transform="rotate(-18 74 81)" fill="#ffffff" opacity="0.24" />
            <path
              d="M96 63 L96 76 M84 67 L86.5 78 M108 67 L105.5 78"
              stroke={p.accent}
              strokeWidth="4"
              strokeLinecap="round"
              opacity="0.6"
            />
            <ellipse cx="96" cy="131" rx="29" ry="18.5" fill={face} opacity="0.92" />
          </g>
        ),
        face: (
          <g>
            <g stroke={p.coatDark} strokeWidth="2.2" strokeLinecap="round" opacity="0.46">
              <path d="M50 119 L31 115 M50 128 L33 130" />
              <path d="M142 119 L161 115 M142 128 L159 130" />
            </g>
            <FaceBase spec={faceSpec} pose={pose} p={p} uid={uid} />
          </g>
        ),
        eyes: <FaceEyes spec={faceSpec} pose={pose} p={p} eyeStyle={eyeStyle} />,
      };
    }

    // ── 4. Lop Bunny ─────────────────────────────────────────────────────────
    case "bunny": {
      const faceSpec: FaceSpec = {
        eyeY: 109,
        eyeDx: 22,
        eyeRx: 6.5,
        eyeRy: 7.9,
        mouthY: 126,
        noseY: 120,
        noseRx: 5.2,
        noseRy: 3.4,
        blushDx: 34,
        blushY: 123,
        mouthKind: "bunny",
      };
      return {
        earL: (
          <g className="companion-svg-ear-l">
            <path
              d="M52 78 C27 86 17 122 23 154 C27 168 43 170 50 156 C57 141 56 108 59 88 Z"
              fill={coat}
              {...contour}
            />
            <path
              d="M45 96 C32 108 29 132 32 150 C35 158 43 156 46 146 C49 132 49 112 50 98 Z"
              fill={p.earInner}
              opacity="0.78"
            />
          </g>
        ),
        earR: (
          <g className="companion-svg-ear-r">
            <path
              d="M140 78 C165 86 175 122 169 154 C165 168 149 170 142 156 C135 141 136 108 133 88 Z"
              fill={coat}
              {...contour}
            />
            <path
              d="M147 96 C160 108 163 132 160 150 C157 158 149 156 146 146 C143 132 143 112 142 98 Z"
              fill={p.earInner}
              opacity="0.78"
            />
          </g>
        ),
        head: (
          <g className="companion-svg-head">
            <ellipse cx="96" cy="108" rx="56" ry="50" fill={coat} {...contour} />
            <ellipse cx="76" cy="78" rx="19" ry="9.5" transform="rotate(-18 76 78)" fill="#ffffff" opacity="0.38" />
            <ellipse cx="96" cy="126" rx="40" ry="27" fill={face} opacity="0.72" />
          </g>
        ),
        face: <FaceBase spec={faceSpec} pose={pose} p={p} uid={uid} />,
        eyes: <FaceEyes spec={faceSpec} pose={pose} p={p} eyeStyle={eyeStyle} />,
      };
    }

    // ── 5. Hamster (NEW) ─────────────────────────────────────────────────────
    case "hamster": {
      const faceSpec: FaceSpec = {
        eyeY: 109,
        eyeDx: 23,
        eyeRx: 6.6,
        eyeRy: 7.4,
        mouthY: 126,
        noseY: 119,
        noseRx: 4.6,
        noseRy: 3.3,
        blushDx: 38,
        blushY: 124,
        mouthKind: "cat",
      };
      return {
        earL: (
          <g className="companion-svg-ear-l">
            <circle cx="52" cy="67" r="16.5" fill={coat} {...contour} />
            <circle cx="53" cy="68" r="9.5" fill={p.earInner} />
          </g>
        ),
        earR: (
          <g className="companion-svg-ear-r">
            <circle cx="140" cy="67" r="16.5" fill={coat} {...contour} />
            <circle cx="139" cy="68" r="9.5" fill={p.earInner} />
          </g>
        ),
        head: (
          <g className="companion-svg-head">
            {/* Extra-chubby pear-bottomed puffy hamster cheeks */}
            <path
              d="M96 60 C128 60 148 76 151 102 C161 114 164 134 152 149 C140 162 120 164 96 164 C72 164 52 162 40 149 C28 134 31 114 41 102 C44 76 64 60 96 60 Z"
              fill={coat}
              {...contour}
            />
            <ellipse cx="75" cy="79" rx="18" ry="8.5" transform="rotate(-16 75 79)" fill="#ffffff" opacity="0.28" />
            {/* Signature creamy cheek pouches + narrow forehead blaze */}
            <path
              d="M96 86 C101 86 105 97 109 109 C121 109 134 111 146 119 C155 127 154 142 145 151 C134 160 116 163 96 163 C76 163 58 160 47 151 C38 142 37 127 46 119 C58 111 71 109 83 109 C87 97 91 86 96 86 Z"
              fill={face}
            />
            <path
              d="M96 60 C128 60 148 76 151 102 C161 114 164 134 152 149 C140 162 120 164 96 164 C72 164 52 162 40 149 C28 134 31 114 41 102 C44 76 64 60 96 60 Z"
              fill="none"
              {...contour}
            />
          </g>
        ),
        face: (
          <g>
            <g stroke={p.coatDark} strokeWidth="2.1" strokeLinecap="round" opacity="0.42">
              <path d="M51 124 L37 121 M52 132 L38 134" />
              <path d="M141 124 L155 121 M140 132 L154 134" />
            </g>
            <FaceBase spec={faceSpec} pose={pose} p={p} uid={uid} />
          </g>
        ),
        eyes: <FaceEyes spec={faceSpec} pose={pose} p={p} eyeStyle={eyeStyle} />,
      };
    }

    // ── 6. Lamb (NEW) ────────────────────────────────────────────────────────
    case "lamb": {
      const faceSpec: FaceSpec = {
        eyeY: 115,
        eyeDx: 21,
        eyeRx: 6.2,
        eyeRy: 7.4,
        mouthY: 132,
        noseY: 125,
        noseRx: 4.6,
        noseRy: 3.1,
        blushDx: 33,
        blushY: 127,
        mouthKind: "bunny",
      };
      return {
        earL: (
          <g className="companion-svg-ear-l">
            <path d="M48 96 C26 98 18 114 23 125 C28 134 45 128 53 114 Z" fill={face} {...contour} />
            <path d="M44 106 C32 108 27 116 30 121 C34 125 43 120 47 113 Z" fill={p.earInner} opacity="0.78" />
          </g>
        ),
        earR: (
          <g className="companion-svg-ear-r">
            <path d="M144 96 C166 98 174 114 169 125 C164 134 147 128 139 114 Z" fill={face} {...contour} />
            <path d="M148 106 C160 108 165 116 162 121 C158 125 149 120 145 113 Z" fill={p.earInner} opacity="0.78" />
          </g>
        ),
        head: (
          <g className="companion-svg-head">
            {/* Soft warm-cream lower face */}
            <ellipse cx="96" cy="117" rx="51" ry="45" fill={face} {...contour} />
            {/* Plush scalloped cloud-wool crown */}
            <path
              d="M44 104 C35 93 38 75 51 70 C54 55 70 46 84 53 C92 43 108 43 116 53 C130 46 146 55 149 70 C162 75 165 93 156 104 C150 101 142 96 135 88 C126 95 113 94 106 87 C99 95 85 95 78 87 C71 94 58 95 49 88 C47 95 45 100 44 104 Z"
              fill={coat}
              {...contour}
            />
            <ellipse cx="77" cy="65" rx="16" ry="8" transform="rotate(-14 77 65)" fill="#ffffff" opacity="0.4" />
            <path
              d="M72 72 Q80 65 88 71 M104 68 Q113 62 121 69"
              stroke={p.coatDark}
              strokeOpacity="0.18"
              strokeWidth="2.2"
              strokeLinecap="round"
              fill="none"
            />
          </g>
        ),
        face: <FaceBase spec={faceSpec} pose={pose} p={p} uid={uid} />,
        eyes: <FaceEyes spec={faceSpec} pose={pose} p={p} eyeStyle={eyeStyle} />,
      };
    }

    // ── 7. Fox ───────────────────────────────────────────────────────────────
    case "fox": {
      const faceSpec: FaceSpec = {
        eyeY: 111,
        eyeDx: 23,
        eyeRx: 6.3,
        eyeRy: 7.4,
        mouthY: 130,
        noseY: 122,
        noseRx: 5.2,
        noseRy: 3.6,
        blushDx: 36,
        blushY: 125,
        mouthKind: "cat",
      };
      return {
        earL: (
          <g className="companion-svg-ear-l">
            <path d="M46 95 C34 55 40 26 53 26 C66 26 82 52 86 73 Z" fill={coat} {...contour} />
            <path d="M41 53 C42 35 47 26 53 26 C59 26 65 35 70 46 C60 47 50 49 41 53 Z" fill={p.accent} />
            <path d="M52 84 C47 64 50 47 57 46 C64 45 73 59 75 72 Z" fill={belly} />
          </g>
        ),
        earR: (
          <g className="companion-svg-ear-r">
            <path d="M146 95 C158 55 152 26 139 26 C126 26 110 52 106 73 Z" fill={coat} {...contour} />
            <path d="M151 53 C150 35 145 26 139 26 C133 26 127 35 122 46 C132 47 142 49 151 53 Z" fill={p.accent} />
            <path d="M140 84 C145 64 142 47 135 46 C128 45 119 59 117 72 Z" fill={belly} />
          </g>
        ),
        head: (
          <g className="companion-svg-head">
            <path
              d="M96 61 C131 61 155 83 157 111 C165 121 160 133 147 138 C134 152 117 161 96 161 C75 161 58 152 45 138 C32 133 27 121 35 111 C37 83 61 61 96 61 Z"
              fill={coat}
              {...contour}
            />
            <ellipse cx="74" cy="80" rx="18" ry="8.5" transform="rotate(-18 74 80)" fill="#ffffff" opacity="0.24" />
            <path
              d="M96 115 C107 115 119 107 135 110 C150 112 162 119 159 128 C151 144 127 161 96 161 C65 161 41 144 33 128 C30 119 42 112 57 110 C73 107 85 115 96 115 Z"
              fill={face}
            />
            <path
              d="M96 61 C131 61 155 83 157 111 C165 121 160 133 147 138 C134 152 117 161 96 161 C75 161 58 152 45 138 C32 133 27 121 35 111 C37 83 61 61 96 61 Z"
              fill="none"
              {...contour}
            />
          </g>
        ),
        face: <FaceBase spec={faceSpec} pose={pose} p={p} uid={uid} />,
        eyes: <FaceEyes spec={faceSpec} pose={pose} p={p} eyeStyle={eyeStyle} />,
      };
    }

    // ── 8. Red Panda ─────────────────────────────────────────────────────────
    case "redpanda": {
      const faceSpec: FaceSpec = {
        eyeY: 110,
        eyeDx: 23,
        eyeRx: 6.4,
        eyeRy: 7.5,
        mouthY: 128,
        noseY: 121,
        noseRx: 5.2,
        noseRy: 3.6,
        blushDx: 36,
        blushY: 125,
        mouthKind: "cat",
      };
      return {
        earL: (
          <g className="companion-svg-ear-l">
            <circle cx="51" cy="70" r="21.5" fill={face} {...contour} />
            <circle cx="54" cy="73" r="14.5" fill={coat} />
          </g>
        ),
        earR: (
          <g className="companion-svg-ear-r">
            <circle cx="141" cy="70" r="21.5" fill={face} {...contour} />
            <circle cx="138" cy="73" r="14.5" fill={coat} />
          </g>
        ),
        head: (
          <g className="companion-svg-head">
            <ellipse cx="96" cy="111" rx="61" ry="51" fill={coat} {...contour} />
            <ellipse cx="74" cy="79" rx="18" ry="8.5" transform="rotate(-18 74 79)" fill="#ffffff" opacity="0.22" />
            <ellipse cx="60" cy="128" rx="20.5" ry="15.5" transform="rotate(14 60 128)" fill={face} />
            <ellipse cx="132" cy="128" rx="20.5" ry="15.5" transform="rotate(-14 132 128)" fill={face} />
            <ellipse cx="96" cy="132" rx="22" ry="16" fill={face} />
            <ellipse cx="96" cy="111" rx="61" ry="51" fill="none" {...contour} />
            <ellipse cx="74" cy="92" rx="6.8" ry="4.5" transform="rotate(-14 74 92)" fill={face} />
            <ellipse cx="118" cy="92" rx="6.8" ry="4.5" transform="rotate(14 118 92)" fill={face} />
          </g>
        ),
        face: <FaceBase spec={faceSpec} pose={pose} p={p} uid={uid} />,
        eyes: <FaceEyes spec={faceSpec} pose={pose} p={p} eyeStyle={eyeStyle} />,
      };
    }

    // ── 9. Bear ──────────────────────────────────────────────────────────────
    case "bear": {
      const faceSpec: FaceSpec = {
        eyeY: 107,
        eyeDx: 23,
        eyeRx: 6.4,
        eyeRy: 7.5,
        mouthY: 127,
        noseY: 118,
        noseRx: 6.4,
        noseRy: 4.6,
        blushDx: 38,
        blushY: 122,
        mouthKind: "bear",
      };
      return {
        earL: (
          <g className="companion-svg-ear-l">
            <circle cx="49" cy="67" r="21.5" fill={coat} {...contour} />
            <circle cx="51" cy="69" r="12.5" fill={p.earInner} opacity="0.86" />
          </g>
        ),
        earR: (
          <g className="companion-svg-ear-r">
            <circle cx="143" cy="67" r="21.5" fill={coat} {...contour} />
            <circle cx="141" cy="69" r="12.5" fill={p.earInner} opacity="0.86" />
          </g>
        ),
        head: (
          <g className="companion-svg-head">
            <ellipse cx="96" cy="111" rx="61" ry="52" fill={coat} {...contour} />
            <ellipse cx="74" cy="79" rx="19" ry="9.5" transform="rotate(-18 74 79)" fill="#ffffff" opacity="0.24" />
            <ellipse cx="96" cy="127" rx="28" ry="20.5" fill={face} />
          </g>
        ),
        face: <FaceBase spec={faceSpec} pose={pose} p={p} uid={uid} />,
        eyes: <FaceEyes spec={faceSpec} pose={pose} p={p} eyeStyle={eyeStyle} />,
      };
    }

    // ── 10. Panda (NEW) ──────────────────────────────────────────────────────
    case "panda": {
      const faceSpec: FaceSpec = {
        eyeY: 111,
        eyeDx: 24,
        eyeRx: 6.4,
        eyeRy: 7.4,
        mouthY: 128,
        noseY: 121,
        noseRx: 6,
        noseRy: 4.1,
        blushDx: 39,
        blushY: 128,
        mouthKind: "bear",
        eyeOnDarkPatch: true,
      };
      return {
        earL: (
          <g className="companion-svg-ear-l">
            <circle cx="49" cy="67" r="21" fill={p.accent} {...contour} />
            <circle cx="46" cy="63" r="7" fill="#ffffff" opacity="0.12" />
          </g>
        ),
        earR: (
          <g className="companion-svg-ear-r">
            <circle cx="143" cy="67" r="21" fill={p.accent} {...contour} />
            <circle cx="140" cy="63" r="7" fill="#ffffff" opacity="0.12" />
          </g>
        ),
        head: (
          <g className="companion-svg-head">
            <ellipse cx="96" cy="111" rx="61" ry="51" fill={coat} {...contour} />
            <ellipse cx="74" cy="78" rx="19" ry="9.5" transform="rotate(-18 74 78)" fill="#ffffff" opacity="0.46" />
          </g>
        ),
        face: (
          <g>
            {/* Iconic softly tilted panda eye patches shift in 2.5D together with face */}
            <ellipse cx="71" cy="111" rx="15.5" ry="19" transform="rotate(18 71 111)" fill={p.accent} />
            <ellipse cx="121" cy="111" rx="15.5" ry="19" transform="rotate(-18 121 111)" fill={p.accent} />
            <FaceBase spec={faceSpec} pose={pose} p={p} uid={uid} />
          </g>
        ),
        eyes: <FaceEyes spec={faceSpec} pose={pose} p={p} eyeStyle={eyeStyle} />,
      };
    }

    // ── 11. Koala (NEW) ──────────────────────────────────────────────────────
    case "koala": {
      const faceSpec: FaceSpec = {
        eyeY: 109,
        eyeDx: 27,
        eyeRx: 6.2,
        eyeRy: 7.2,
        mouthY: 135,
        blushDx: 36,
        blushY: 124,
        mouthKind: "smile",
      };
      return {
        earL: (
          <g className="companion-svg-ear-l">
            <circle cx="38" cy="94" r="27" fill={coat} {...contour} />
            <path
              d="M44 76 C30 76 21 86 22 98 C23 108 32 115 44 113 C41 106 42 98 46 94 C41 88 41 82 44 76 Z"
              fill={p.earInner}
            />
          </g>
        ),
        earR: (
          <g className="companion-svg-ear-r">
            <circle cx="154" cy="94" r="27" fill={coat} {...contour} />
            <path
              d="M148 76 C162 76 171 86 170 98 C169 108 160 115 148 113 C151 106 150 98 146 94 C151 88 151 82 148 76 Z"
              fill={p.earInner}
            />
          </g>
        ),
        head: (
          <g className="companion-svg-head">
            <ellipse cx="96" cy="112" rx="57" ry="49" fill={coat} {...contour} />
            <ellipse cx="76" cy="82" rx="18" ry="9" transform="rotate(-16 76 82)" fill="#ffffff" opacity="0.26" />
            <ellipse cx="96" cy="134" rx="34" ry="22" fill={face} opacity="0.58" />
          </g>
        ),
        face: (
          <g>
            <FaceBase spec={faceSpec} pose={pose} p={p} uid={uid} />
            {/* Iconic smooth sculpted oval koala nose */}
            <ellipse cx="96" cy="118" rx="9.5" ry="13.5" fill={p.nose} />
            <ellipse cx="93" cy="113" rx="3" ry="4.5" transform="rotate(-14 93 113)" fill="#ffffff" opacity="0.28" />
          </g>
        ),
        eyes: <FaceEyes spec={faceSpec} pose={pose} p={p} eyeStyle={eyeStyle} />,
      };
    }

    // ── 12. Owl ──────────────────────────────────────────────────────────────
    case "owl": {
      const faceSpec: FaceSpec = {
        eyeY: 108,
        eyeDx: 23,
        eyeRx: 8.4,
        eyeRy: 9.2,
        mouthY: 124,
        blushDx: 36,
        blushY: 124,
        mouthKind: "beak",
      };
      return {
        earL: (
          <g className="companion-svg-ear-l">
            <path d="M48 84 C37 59 45 43 59 50 C69 55 76 64 80 72 Z" fill={coat} {...contour} />
            <path d="M53 76 C48 63 52 56 60 59 C66 62 71 67 73 72 Z" fill={p.coatDark} opacity="0.25" />
          </g>
        ),
        earR: (
          <g className="companion-svg-ear-r">
            <path d="M144 84 C155 59 147 43 133 50 C123 55 116 64 112 72 Z" fill={coat} {...contour} />
            <path d="M139 76 C144 63 140 56 132 59 C126 62 121 67 119 72 Z" fill={p.coatDark} opacity="0.25" />
          </g>
        ),
        head: (
          <g className="companion-svg-head">
            <ellipse cx="96" cy="111" rx="60" ry="52" fill={coat} {...contour} />
            <ellipse cx="75" cy="78" rx="18" ry="8.5" transform="rotate(-18 75 78)" fill="#ffffff" opacity="0.22" />
            {/* Heart-shaped owl facial disc */}
            <path
              d="M96 86 C108 73 133 74 144 91 C154 107 148 131 131 141 C120 148 106 146 96 144 C86 146 72 148 61 141 C44 131 38 107 48 91 C59 74 84 73 96 86 Z"
              fill={face}
            />
            {/* Delicate forehead feather chevrons */}
            <path
              d="M84 70 Q90 75 96 70 Q102 75 108 70"
              stroke={p.accent}
              strokeWidth="2.4"
              strokeLinecap="round"
              fill="none"
              opacity="0.6"
            />
          </g>
        ),
        face: <FaceBase spec={faceSpec} pose={pose} p={p} uid={uid} />,
        eyes: <FaceEyes spec={faceSpec} pose={pose} p={p} eyeStyle={eyeStyle} />,
      };
    }

    // ── 13. Capybara ─────────────────────────────────────────────────────────
    case "capybara": {
      const faceSpec: FaceSpec = {
        eyeY: 103,
        eyeDx: 25,
        eyeRx: 6.6,
        eyeRy: 6.2,
        mouthY: 132,
        noseY: 120,
        noseRx: 7.6,
        noseRy: 4.8,
        blushDx: 38,
        blushY: 121,
        mouthKind: "capy",
        relaxedIdle: true,
      };
      return {
        earL: (
          <g className="companion-svg-ear-l">
            <ellipse cx="47" cy="77" rx="13.5" ry="15" transform="rotate(-24 47 77)" fill={coat} {...contour} />
            <ellipse cx="48.5" cy="78.5" rx="7.5" ry="8.5" transform="rotate(-24 48.5 78.5)" fill={p.earInner} />
          </g>
        ),
        earR: (
          <g className="companion-svg-ear-r">
            <ellipse cx="145" cy="77" rx="13.5" ry="15" transform="rotate(24 145 77)" fill={coat} {...contour} />
            <ellipse cx="143.5" cy="78.5" rx="7.5" ry="8.5" transform="rotate(24 143.5 78.5)" fill={p.earInner} />
          </g>
        ),
        head: (
          <g className="companion-svg-head">
            <path
              d="M96 58 C134 58 156 76 157 112 C158 145 138 164 96 164 C54 164 34 145 35 112 C36 76 58 58 96 58 Z"
              fill={coat}
              {...contour}
            />
            <ellipse cx="76" cy="77" rx="20" ry="8.5" transform="rotate(-14 76 77)" fill="#ffffff" opacity="0.18" />
            <ellipse cx="96" cy="129" rx="34" ry="23" fill={face} />
          </g>
        ),
        face: <FaceBase spec={faceSpec} pose={pose} p={p} uid={uid} />,
        eyes: <FaceEyes spec={faceSpec} pose={pose} p={p} eyeStyle={eyeStyle} />,
      };
    }

    // ── 14. Otter (NEW) ──────────────────────────────────────────────────────
    case "otter": {
      const faceSpec: FaceSpec = {
        eyeY: 104,
        eyeDx: 23,
        eyeRx: 6.4,
        eyeRy: 7.4,
        mouthY: 126,
        noseY: 117,
        noseRx: 6.8,
        noseRy: 4.5,
        blushDx: 36,
        blushY: 120,
        mouthKind: "cat",
      };
      return {
        earL: (
          <g className="companion-svg-ear-l">
            <circle cx="40" cy="91" r="13.5" fill={coat} {...contour} />
            <circle cx="41" cy="92" r="7.2" fill={p.earInner} />
          </g>
        ),
        earR: (
          <g className="companion-svg-ear-r">
            <circle cx="152" cy="91" r="13.5" fill={coat} {...contour} />
            <circle cx="151" cy="92" r="7.2" fill={p.earInner} />
          </g>
        ),
        head: (
          <g className="companion-svg-head">
            <ellipse cx="96" cy="112" rx="59" ry="49" fill={coat} {...contour} />
            <ellipse cx="75" cy="81" rx="18" ry="8.5" transform="rotate(-16 75 81)" fill="#ffffff" opacity="0.22" />
            {/* Creamy wide otter lower face */}
            <path
              d="M96 96 C114 96 130 102 141 115 C149 125 147 142 136 151 C124 159 110 161 96 161 C82 161 68 159 56 151 C45 142 43 125 51 115 C62 102 78 96 96 96 Z"
              fill={face}
            />
            <ellipse cx="96" cy="112" rx="59" ry="49" fill="none" {...contour} />
          </g>
        ),
        face: (
          <g>
            {/* Dainty whisker pads & short whiskers */}
            <g fill={p.coatDark} opacity="0.34">
              <circle cx="71" cy="126" r="1.5" />
              <circle cx="66" cy="129" r="1.4" />
              <circle cx="121" cy="126" r="1.5" />
              <circle cx="126" cy="129" r="1.4" />
            </g>
            <g stroke={p.coatDark} strokeWidth="2" strokeLinecap="round" opacity="0.4">
              <path d="M55 123 L37 120 M56 131 L39 133" />
              <path d="M137 123 L155 120 M136 131 L153 133" />
            </g>
            <FaceBase spec={faceSpec} pose={pose} p={p} uid={uid} />
          </g>
        ),
        eyes: <FaceEyes spec={faceSpec} pose={pose} p={p} eyeStyle={eyeStyle} />,
      };
    }

    // ── 15. Penguin (NEW) ────────────────────────────────────────────────────
    case "penguin": {
      const faceSpec: FaceSpec = {
        eyeY: 108,
        eyeDx: 23,
        eyeRx: 6.6,
        eyeRy: 7.7,
        mouthY: 124,
        blushDx: 35,
        blushY: 122,
        mouthKind: "penguin_beak",
      };
      return {
        earL: (
          <g className="companion-svg-ear-l">
            {/* Cute bouncy little penguin head tuft */}
            <path
              d="M92 62 C88 49 95 42 101 47 C103 43 111 45 108 55 C106 59 103 62 98 63 Z"
              fill={coat}
              {...contour}
            />
          </g>
        ),
        earR: null,
        head: (
          <g className="companion-svg-head">
            <ellipse cx="96" cy="112" rx="58" ry="51" fill={coat} {...contour} />
            <ellipse cx="75" cy="79" rx="18" ry="8.5" transform="rotate(-18 75 79)" fill="#ffffff" opacity="0.22" />
            {/* Crisp heart-arched white penguin face mask */}
            <path
              d="M96 92 C105 78 130 78 142 94 C153 109 151 136 136 150 C125 159 111 163 96 163 C81 163 67 159 56 150 C41 136 39 109 50 94 C62 78 87 78 96 92 Z"
              fill={face}
            />
            <ellipse cx="96" cy="112" rx="58" ry="51" fill="none" {...contour} />
          </g>
        ),
        face: <FaceBase spec={faceSpec} pose={pose} p={p} uid={uid} />,
        eyes: <FaceEyes spec={faceSpec} pose={pose} p={p} eyeStyle={eyeStyle} />,
      };
    }

    // ── 16. Seal (NEW) ───────────────────────────────────────────────────────
    case "seal": {
      const faceSpec: FaceSpec = {
        eyeY: 104,
        eyeDx: 24,
        eyeRx: 7.4,
        eyeRy: 8.3,
        mouthY: 127,
        noseY: 118,
        noseRx: 6,
        noseRy: 4,
        blushDx: 37,
        blushY: 120,
        mouthKind: "cat",
      };
      return {
        earL: null,
        earR: null,
        head: (
          <g className="companion-svg-head">
            {/* Pure earless mochi-teardrop seal silhouette */}
            <path
              d="M96 59 C129 59 150 77 156 108 C161 137 144 162 96 162 C48 162 31 137 36 108 C42 77 63 59 96 59 Z"
              fill={coat}
              {...contour}
            />
            <ellipse cx="76" cy="79" rx="19" ry="9.5" transform="rotate(-18 76 79)" fill="#ffffff" opacity="0.4" />
            {/* Tiny subtle harp-seal brow spots */}
            <ellipse cx="75" cy="87" rx="4.5" ry="2.6" transform="rotate(-12 75 87)" fill={p.accent} opacity="0.52" />
            <ellipse cx="117" cy="87" rx="4.5" ry="2.6" transform="rotate(12 117 87)" fill={p.accent} opacity="0.52" />
          </g>
        ),
        face: (
          <g>
            {/* Plush twin-cloud whisker pads */}
            <ellipse cx="86" cy="126" rx="14.5" ry="11" fill={face} opacity="0.92" />
            <ellipse cx="106" cy="126" rx="14.5" ry="11" fill={face} opacity="0.92" />
            <g fill={p.coatDark} opacity="0.38">
              <circle cx="77" cy="125" r="1.4" />
              <circle cx="81" cy="129" r="1.3" />
              <circle cx="115" cy="125" r="1.4" />
              <circle cx="111" cy="129" r="1.3" />
            </g>
            <g stroke={p.coatDark} strokeWidth="2" strokeLinecap="round" opacity="0.38">
              <path d="M62 123 L45 121 M63 131 L47 133" />
              <path d="M130 123 L147 121 M129 131 L145 133" />
            </g>
            <FaceBase spec={faceSpec} pose={pose} p={p} uid={uid} />
          </g>
        ),
        eyes: <FaceEyes spec={faceSpec} pose={pose} p={p} eyeStyle={eyeStyle} />,
      };
    }

    // ── 17. Frog (NEW) ───────────────────────────────────────────────────────
    case "frog": {
      const faceSpec: FaceSpec = {
        eyeY: 77,
        eyeDx: 29,
        eyeRx: 7.4,
        eyeRy: 8,
        mouthY: 121,
        blushDx: 39,
        blushY: 117,
        mouthKind: "frog",
      };
      return {
        earL: null,
        earR: null,
        head: (
          <g className="companion-svg-head">
            {/* Twin iconic raised eye domes fused cleanly with wide squishy pillow head */}
            <path
              d="M96 74 C101 59 112 52 125 52 C140 52 151 64 150 79 C150 82 149 85 148 87 C157 96 161 107 161 119 C161 146 135 164 96 164 C57 164 31 146 31 119 C31 107 35 96 44 87 C43 85 42 82 42 79 C41 64 52 52 67 52 C80 52 91 59 96 74 Z"
              fill={coat}
              {...contour}
            />
            {/* Soft glossy highlights on eye domes & crown */}
            <ellipse cx="60" cy="63" rx="9" ry="5" transform="rotate(-24 60 63)" fill="#ffffff" opacity="0.28" />
            <ellipse cx="118" cy="63" rx="9" ry="5" transform="rotate(-20 118 63)" fill="#ffffff" opacity="0.24" />
            {/* Soft cream lower chin crescent */}
            <path
              d="M44 134 C54 152 73 163 96 163 C119 163 138 152 148 134 C134 143 116 147 96 147 C76 147 58 143 44 134 Z"
              fill={face}
              opacity="0.88"
            />
            <path
              d="M96 74 C101 59 112 52 125 52 C140 52 151 64 150 79 C150 82 149 85 148 87 C157 96 161 107 161 119 C161 146 135 164 96 164 C57 164 31 146 31 119 C31 107 35 96 44 87 C43 85 42 82 42 79 C41 64 52 52 67 52 C80 52 91 59 96 74 Z"
              fill="none"
              {...contour}
            />
          </g>
        ),
        face: <FaceBase spec={faceSpec} pose={pose} p={p} uid={uid} />,
        eyes: <FaceEyes spec={faceSpec} pose={pose} p={p} eyeStyle={eyeStyle} />,
      };
    }
  }
}

export function SpeciesArtwork({
  speciesId,
  pose,
  p,
  uid,
  layer = "all",
  eyeStyle = "default",
}: {
  speciesId: CompanionSpeciesId;
  pose: CompanionPoseState;
  p: CompanionColorPalette;
  uid: string;
  layer?: SpeciesPartLayer;
  eyeStyle?: CompanionEyeStyle;
}) {
  const layers = buildSpeciesLayers(speciesId, pose, p, uid, eyeStyle);
  const meta = SPECIES_RIG_META[speciesId];
  if (layer === "earL") return <>{layers.earL}</>;
  if (layer === "earR") return <>{layers.earR}</>;
  if (layer === "head") return <>{layers.head}</>;
  if (layer === "face") return <>{layers.face}</>;
  if (layer === "eyes") return <>{layers.eyes}</>;
  return (
    <>
      {meta.earPlacement === "back" ? (
        <>
          {layers.earL}
          {layers.earR}
        </>
      ) : null}
      {layers.head}
      {meta.earPlacement === "front" ? (
        <>
          {layers.earL}
          {layers.earR}
        </>
      ) : null}
      {layers.face}
      {layers.eyes}
    </>
  );
}
