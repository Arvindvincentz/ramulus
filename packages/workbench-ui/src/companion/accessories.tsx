// Species-calibrated head-native multi-slot accessories on a clean 192×192 canvas
// rendered atop any of the 17 head-only layered SVG Companions (or optionally onto custom portraits).
import type { CompanionAccessoryId } from "@ramulus/companion";

export interface CompanionAnchors {
  /** Y center of the eyes. */
  eyeY: number;
  /** Horizontal distance from x=96 to each eye center. */
  eyeDx: number;
  /** Base eye radius for sizing glasses & shades cleanly. */
  eyeR: number;
  /** Y position of the top crown of the head (for sprout / tangerine / beret / crown / halo). */
  topY: number;
  /** Approximate head half-width (for headphones earcups). */
  headRx: number;
  /** Optional Y center for headphone earcups (defaults to eyeY + 2). */
  cupY?: number;
  /** Anchor for ear-side accessories (ribbon bow, daisy flower, lucky clover). */
  earAccX: number;
  earAccY: number;
  /** Anchor for cheek-mounted accessories (pastel cheek plaster). */
  cheekX: number;
  cheekY: number;
}

export const DEFAULT_CUSTOM_ANCHORS: CompanionAnchors = {
  eyeY: 110,
  eyeDx: 23,
  eyeR: 7,
  topY: 56,
  headRx: 60,
  earAccX: 136,
  earAccY: 66,
  cheekX: 130,
  cheekY: 126,
};

export function CompanionAccessoriesLayer({
  accessoryIds,
  anchors,
  uid,
  accentById,
}: {
  accessoryIds: readonly CompanionAccessoryId[];
  anchors: CompanionAnchors;
  uid: string;
  accentById: (id: CompanionAccessoryId) => string;
}) {
  if (accessoryIds.length === 0) return null;
  return (
    <>
      <AccessoryGradientDefs uid={uid} ids={accessoryIds} />
      {accessoryIds.map((id) => (
        <CompanionAccessoryLayer key={id} accessoryId={id} anchors={anchors} uid={uid} accent={accentById(id)} />
      ))}
    </>
  );
}

export function CompanionAccessoryLayer({
  accessoryId,
  anchors,
  uid,
  accent,
}: {
  accessoryId: CompanionAccessoryId;
  anchors: CompanionAnchors;
  uid: string;
  accent: string;
}) {
  switch (accessoryId) {
    case "none":
      return null;

    // ── Head slot ────────────────────────────────────────────────────────────
    case "sprout": {
      const y = anchors.topY;
      return (
        <g className="companion-acc companion-acc-sprout" transform={`translate(96, ${y})`}>
          <path d="M0 5 C-1 -9 -1 -18 1 -25" stroke="#53854a" strokeWidth="4.6" strokeLinecap="round" fill="none" />
          <path
            d="M0 -19 C-18 -30 -27 -18 -18 -7 C-10 -1 -2 -10 0 -19 Z"
            fill={`url(#${uid}-acc-leaf)`}
            stroke="#4c7a44"
            strokeOpacity="0.28"
            strokeWidth="1.4"
          />
          <path
            d="M1 -23 C18 -36 30 -22 21 -10 C12 -2 3 -12 1 -23 Z"
            fill={`url(#${uid}-acc-leaf2)`}
            stroke="#4c7a44"
            strokeOpacity="0.28"
            strokeWidth="1.4"
          />
          <path
            d="M-14 -13 C-9 -14 -4 -16 -1 -18"
            stroke="#d4f0b2"
            strokeWidth="1.6"
            strokeLinecap="round"
            fill="none"
            opacity="0.78"
          />
          <path
            d="M16 -18 C11 -18 6 -19 2 -21"
            stroke="#e0f5c4"
            strokeWidth="1.6"
            strokeLinecap="round"
            fill="none"
            opacity="0.82"
          />
        </g>
      );
    }

    case "tangerine": {
      const y = anchors.topY - 10;
      return (
        <g className="companion-acc companion-acc-tangerine" transform={`translate(96, ${y})`}>
          <ellipse cx="0" cy="13" rx="16.5" ry="4.6" fill="#2d2018" opacity="0.18" />
          <ellipse
            cx="0"
            cy="0"
            rx="19"
            ry="15.5"
            fill={`url(#${uid}-acc-orange)`}
            stroke="#b55d1c"
            strokeOpacity="0.28"
            strokeWidth="1.5"
          />
          <ellipse
            cx="-6.5"
            cy="-5.2"
            rx="5.4"
            ry="3"
            transform="rotate(-22 -6.5 -5.2)"
            fill="#fff5dc"
            opacity="0.58"
          />
          <circle cx="0" cy="-14.2" r="2.6" fill="#4f7c42" />
          <path d="M0 -14.8 C7 -23 18 -20 16 -13 C11 -9.5 4.5 -10.5 0 -14.8 Z" fill="#6ea458" />
        </g>
      );
    }

    case "beret": {
      const y = anchors.topY - 1;
      return (
        <g className="companion-acc companion-acc-beret" transform={`translate(96, ${y}) rotate(-7)`}>
          <ellipse cx="0" cy="8.5" rx="39" ry="7.5" fill="#462822" opacity="0.16" />
          <path
            d="M-40 5 C-43 -14 -21 -27 6 -25 C31 -24 47 -11 41 5 C34 12 -32 12 -40 5 Z"
            fill={`url(#${uid}-acc-beret)`}
            stroke="#8a493d"
            strokeOpacity="0.34"
            strokeWidth="1.7"
            strokeLinejoin="round"
          />
          <ellipse cx="-11" cy="-14" rx="15" ry="5.6" transform="rotate(-10 -11 -14)" fill="#ffffff" opacity="0.3" />
          <path d="M3 -25 C5 -32 10 -33 12 -28" stroke="#8a493d" strokeWidth="3.6" strokeLinecap="round" fill="none" />
          <path
            d="M-34 5 Q0 12 35 5"
            stroke="#6f392f"
            strokeOpacity="0.42"
            strokeWidth="2.6"
            strokeLinecap="round"
            fill="none"
          />
        </g>
      );
    }

    case "headphones": {
      const { topY, headRx, eyeY } = anchors;
      const cupY = anchors.cupY ?? eyeY + 2;
      const bandTop = Math.max(16, topY - 14);
      const lx = 96 - headRx - 2;
      const rx = 96 + headRx + 2;
      return (
        <g className="companion-acc companion-acc-headphones">
          <path
            d={`M${lx + 3} ${cupY - 8} C${lx + 1} ${bandTop - 4} ${rx - 1} ${bandTop - 4} ${rx - 3} ${cupY - 8}`}
            stroke="#f1eae0"
            strokeWidth="9.5"
            strokeLinecap="round"
            fill="none"
          />
          <path
            d={`M${lx + 3} ${cupY - 8} C${lx + 1} ${bandTop - 4} ${rx - 1} ${bandTop - 4} ${rx - 3} ${cupY - 8}`}
            stroke={accent}
            strokeWidth="3.6"
            strokeLinecap="round"
            fill="none"
            opacity="0.76"
          />
          <rect
            x={lx - 10}
            y={cupY - 17}
            width="16"
            height="34"
            rx="8"
            fill="#f1eae0"
            stroke="#c9beb0"
            strokeWidth="1.7"
          />
          <rect x={lx - 6.5} y={cupY - 12} width="6.5" height="24" rx="3.2" fill={accent} opacity="0.82" />
          <rect
            x={rx - 6}
            y={cupY - 17}
            width="16"
            height="34"
            rx="8"
            fill="#f1eae0"
            stroke="#c9beb0"
            strokeWidth="1.7"
          />
          <rect x={rx} y={cupY - 12} width="6.5" height="24" rx="3.2" fill={accent} opacity="0.82" />
        </g>
      );
    }

    case "crown": {
      const y = anchors.topY - 4;
      return (
        <g className="companion-acc companion-acc-crown" transform={`translate(96, ${y})`}>
          <ellipse cx="0" cy="6.5" rx="22" ry="4.5" fill="#4f3718" opacity="0.16" />
          <path
            d="M-21 4 L-24 -14 L-10 -5 L0 -20 L10 -5 L24 -14 L21 4 C14 8 -14 8 -21 4 Z"
            fill={`url(#${uid}-acc-star)`}
            stroke="#c28e2f"
            strokeOpacity="0.45"
            strokeWidth="1.6"
            strokeLinejoin="round"
          />
          <circle cx="-24" cy="-15" r="3.4" fill="#fff2b5" stroke="#c79538" strokeWidth="1.2" />
          <circle cx="0" cy="-21.5" r="4" fill="#fff5c9" stroke="#c79538" strokeWidth="1.2" />
          <circle cx="24" cy="-15" r="3.4" fill="#fff2b5" stroke="#c79538" strokeWidth="1.2" />
          <circle cx="0" cy="-3" r="3" fill="#eb8d9e" opacity="0.88" />
        </g>
      );
    }

    // ── Ear slot ─────────────────────────────────────────────────────────────
    case "bow": {
      const { earAccX, earAccY } = anchors;
      return (
        <g className="companion-acc companion-acc-bow" transform={`translate(${earAccX}, ${earAccY}) rotate(15)`}>
          <path
            d="M-2 0 C-17 -14 -25 -2 -18 8 C-12 15 -4 7 -2 2 Z"
            fill={`url(#${uid}-acc-bow)`}
            stroke="#b8607b"
            strokeOpacity="0.28"
            strokeWidth="1.3"
          />
          <path
            d="M2 0 C17 -14 25 -2 18 8 C12 15 4 7 2 2 Z"
            fill={`url(#${uid}-acc-bow)`}
            stroke="#b8607b"
            strokeOpacity="0.28"
            strokeWidth="1.3"
          />
          <path d="M-4 5 L-12 18 L-3 13.5 Z" fill="#cb728d" opacity="0.9" />
          <path d="M4 5 L12 18 L3 13.5 Z" fill="#cb728d" opacity="0.9" />
          <ellipse
            cx="0"
            cy="1"
            rx="6"
            ry="5.2"
            fill="#f9bfd0"
            stroke="#c6728c"
            strokeOpacity="0.3"
            strokeWidth="1.2"
          />
        </g>
      );
    }

    case "flower": {
      const { earAccX, earAccY } = anchors;
      return (
        <g className="companion-acc companion-acc-flower" transform={`translate(${earAccX}, ${earAccY}) rotate(10)`}>
          <ellipse cx="0" cy="2" rx="15" ry="13" fill="#473a2c" opacity="0.1" />
          {[0, 72, 144, 216, 288].map((deg) => (
            <ellipse
              key={deg}
              cx="0"
              cy="-9.5"
              rx="6.2"
              ry="8.6"
              transform={`rotate(${deg})`}
              fill="#fffdf8"
              stroke="#d5cbb8"
              strokeWidth="1.3"
            />
          ))}
          <circle cx="0" cy="0" r="6.4" fill={`url(#${uid}-acc-star)`} stroke="#d19a38" strokeWidth="1.2" />
          <circle cx="-1.8" cy="-1.8" r="1.8" fill="#fffdf2" opacity="0.72" />
        </g>
      );
    }

    case "clover": {
      const { earAccX, earAccY } = anchors;
      return (
        <g className="companion-acc companion-acc-clover" transform={`translate(${earAccX}, ${earAccY}) rotate(14)`}>
          <path d="M0 2 C-1 10 -4 15 -7 18" stroke="#4f824b" strokeWidth="2.8" strokeLinecap="round" fill="none" />
          {[0, 90, 180, 270].map((deg) => (
            <path
              key={deg}
              d="M0 -1 C-6 -6 -9 -14 -3 -16 C0 -17 0 -13 0 -13 C0 -13 0 -17 3 -16 C9 -14 6 -6 0 -1 Z"
              transform={`rotate(${deg})`}
              fill={`url(#${uid}-acc-leaf2)`}
              stroke="#4a7b45"
              strokeOpacity="0.32"
              strokeWidth="1.2"
            />
          ))}
          <circle cx="0" cy="0" r="2.4" fill="#d8f2b8" />
        </g>
      );
    }

    // ── Eyes & Face slot ─────────────────────────────────────────────────────
    case "glasses": {
      const { eyeY, eyeDx } = anchors;
      const r = Math.max(14.5, Math.min(18.5, eyeDx * 0.72));
      const lx = 96 - eyeDx;
      const rx = 96 + eyeDx;
      return (
        <g className="companion-acc companion-acc-glasses">
          <circle cx={lx} cy={eyeY} r={r} fill="#fffaf0" fillOpacity="0.22" stroke="#b98a44" strokeWidth="3.1" />
          <circle cx={rx} cy={eyeY} r={r} fill="#fffaf0" fillOpacity="0.22" stroke="#b98a44" strokeWidth="3.1" />
          <path
            d={`M${lx + r - 1} ${eyeY - 1} Q96 ${eyeY - 5.5} ${rx - r + 1} ${eyeY - 1}`}
            stroke="#b98a44"
            strokeWidth="2.8"
            strokeLinecap="round"
            fill="none"
          />
          <path
            d={`M${lx - r + 4.5} ${eyeY - r + 5.5} A${r - 3.5} ${r - 3.5} 0 0 1 ${lx - 2} ${eyeY - r + 3.2}`}
            stroke="#ffffff"
            strokeWidth="2.2"
            strokeLinecap="round"
            fill="none"
            opacity="0.7"
          />
          <path
            d={`M${rx - r + 4.5} ${eyeY - r + 5.5} A${r - 3.5} ${r - 3.5} 0 0 1 ${rx - 2} ${eyeY - r + 3.2}`}
            stroke="#ffffff"
            strokeWidth="2.2"
            strokeLinecap="round"
            fill="none"
            opacity="0.7"
          />
        </g>
      );
    }

    case "shades": {
      const { eyeY, eyeDx } = anchors;
      const rw = Math.max(15.5, Math.min(19.5, eyeDx * 0.75));
      const rh = rw * 0.78;
      const lx = 96 - eyeDx;
      const rx = 96 + eyeDx;
      return (
        <g className="companion-acc companion-acc-shades">
          <rect
            x={lx - rw}
            y={eyeY - rh}
            width={rw * 2}
            height={rh * 2}
            rx={rh * 0.82}
            fill={`url(#${uid}-acc-shades)`}
            stroke="#4b3a30"
            strokeWidth="2.6"
          />
          <rect
            x={rx - rw}
            y={eyeY - rh}
            width={rw * 2}
            height={rh * 2}
            rx={rh * 0.82}
            fill={`url(#${uid}-acc-shades)`}
            stroke="#4b3a30"
            strokeWidth="2.6"
          />
          <path
            d={`M${lx + rw - 1} ${eyeY - 2} Q96 ${eyeY - 6} ${rx - rw + 1} ${eyeY - 2}`}
            stroke="#c69b54"
            strokeWidth="3"
            strokeLinecap="round"
            fill="none"
          />
          <path
            d={`M${lx - rw + 5} ${eyeY - rh + 5} L${lx - 2} ${eyeY - rh + 5}`}
            stroke="#ffffff"
            strokeWidth="2.4"
            strokeLinecap="round"
            opacity="0.48"
          />
          <path
            d={`M${rx - rw + 5} ${eyeY - rh + 5} L${rx - 2} ${eyeY - rh + 5}`}
            stroke="#ffffff"
            strokeWidth="2.4"
            strokeLinecap="round"
            opacity="0.48"
          />
        </g>
      );
    }

    case "bandaid": {
      const { cheekX, cheekY } = anchors;
      return (
        <g
          className="companion-acc companion-acc-bandaid"
          transform={`translate(${cheekX}, ${cheekY}) rotate(-18) scale(1.12)`}
        >
          <rect
            x="-13"
            y="-5.5"
            width="26"
            height="11"
            rx="5.5"
            fill={`url(#${uid}-acc-bandaid)`}
            stroke="#b8725a"
            strokeOpacity="0.58"
            strokeWidth="1.5"
          />
          <rect x="-5.5" y="-4.5" width="11" height="9" rx="2.5" fill="#fff7ee" opacity="0.92" />
          <circle cx="-8.8" cy="-1.6" r="1.05" fill="#b8725a" opacity="0.68" />
          <circle cx="-8.8" cy="1.6" r="1.05" fill="#b8725a" opacity="0.68" />
          <circle cx="8.8" cy="-1.6" r="1.05" fill="#b8725a" opacity="0.68" />
          <circle cx="8.8" cy="1.6" r="1.05" fill="#b8725a" opacity="0.68" />
        </g>
      );
    }

    // ── Charm slot ───────────────────────────────────────────────────────────
    case "star": {
      const y = Math.max(24, anchors.topY - 12);
      return (
        <g className="companion-acc companion-acc-star" transform={`translate(148, ${y + 6})`}>
          <circle cx="0" cy="0" r="16" fill="#f7d572" opacity="0.24" />
          <path
            d="M0 -12 L3.4 -4 L12 -3.1 L5.5 2.6 L7.5 11.2 L0 6.7 L-7.5 11.2 L-5.5 2.6 L-12 -3.1 L-3.4 -4 Z"
            fill={`url(#${uid}-acc-star)`}
            stroke="#deaa3c"
            strokeWidth="1.2"
            strokeLinejoin="round"
          />
          <circle cx="-2.4" cy="-2.8" r="2" fill="#fffdf4" opacity="0.88" />
        </g>
      );
    }

    case "halo": {
      const y = Math.max(15, anchors.topY - 24);
      return (
        <g className="companion-acc companion-acc-halo" transform={`translate(96, ${y})`}>
          <ellipse cx="0" cy="0" rx="32" ry="8.8" fill="none" stroke="#f7e3a1" strokeWidth="7.5" opacity="0.28" />
          <ellipse cx="0" cy="0" rx="31" ry="8.2" fill="none" stroke={`url(#${uid}-acc-halo)`} strokeWidth="3.6" />
          <path
            d="M-18 -5.4 Q-4 -8.8 12 -6.8"
            stroke="#ffffff"
            strokeWidth="1.7"
            strokeLinecap="round"
            fill="none"
            opacity="0.75"
          />
        </g>
      );
    }

    case "heart": {
      const y = Math.max(26, anchors.topY - 8);
      return (
        <g className="companion-acc companion-acc-heart" transform={`translate(150, ${y + 8}) rotate(12)`}>
          <circle cx="0" cy="0" r="15" fill="#f2a6b6" opacity="0.2" />
          <path
            d="M0 10.5 C-11 3.5 -14 -4.5 -8.5 -9.5 C-4.2 -13.2 0 -8.8 0 -6.4 C0 -8.8 4.2 -13.2 8.5 -9.5 C14 -4.5 11 3.5 0 10.5 Z"
            fill={`url(#${uid}-acc-bow)`}
            stroke="#c96b85"
            strokeOpacity="0.32"
            strokeWidth="1.2"
          />
          <ellipse
            cx="-4.2"
            cy="-4.6"
            rx="2.6"
            ry="1.5"
            transform="rotate(-28 -4.2 -4.6)"
            fill="#ffffff"
            opacity="0.65"
          />
        </g>
      );
    }
  }
}

// Keep shared paints unique within a portrait and omit unused stops in repeated thumbnails.
function AccessoryGradientDefs({ uid, ids }: { uid: string; ids: readonly CompanionAccessoryId[] }) {
  return (
    <defs>
      {ids.includes("sprout") ? (
        <linearGradient id={`${uid}-acc-leaf`} x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor="#a7d787" />
          <stop offset="100%" stopColor="#659b56" />
        </linearGradient>
      ) : null}
      {ids.includes("sprout") || ids.includes("clover") ? (
        <linearGradient id={`${uid}-acc-leaf2`} x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor="#bfe497" />
          <stop offset="100%" stopColor="#77ad64" />
        </linearGradient>
      ) : null}
      {ids.includes("tangerine") ? (
        <radialGradient id={`${uid}-acc-orange`} cx="35%" cy="30%" r="70%">
          <stop offset="0%" stopColor="#ffbe63" />
          <stop offset="65%" stopColor="#ef8e38" />
          <stop offset="100%" stopColor="#cf6d21" />
        </radialGradient>
      ) : null}
      {ids.includes("bow") || ids.includes("heart") ? (
        <linearGradient id={`${uid}-acc-bow`} x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor="#f7b4c8" />
          <stop offset="100%" stopColor="#d97b97" />
        </linearGradient>
      ) : null}
      {ids.includes("crown") || ids.includes("flower") || ids.includes("star") ? (
        <radialGradient id={`${uid}-acc-star`} cx="38%" cy="32%" r="70%">
          <stop offset="0%" stopColor="#fff3b5" />
          <stop offset="65%" stopColor="#f5c956" />
          <stop offset="100%" stopColor="#dda133" />
        </radialGradient>
      ) : null}
      {ids.includes("beret") ? (
        <radialGradient id={`${uid}-acc-beret`} cx="34%" cy="28%" r="74%">
          <stop offset="0%" stopColor="#d99384" />
          <stop offset="58%" stopColor="#b96d5e" />
          <stop offset="100%" stopColor="#8d4d42" />
        </radialGradient>
      ) : null}
      {ids.includes("halo") ? (
        <linearGradient id={`${uid}-acc-halo`} x1="0%" y1="0%" x2="100%" y2="0%">
          <stop offset="0%" stopColor="#e8cc82" />
          <stop offset="50%" stopColor="#fff3c9" />
          <stop offset="100%" stopColor="#d9b464" />
        </linearGradient>
      ) : null}
      {ids.includes("shades") ? (
        <linearGradient id={`${uid}-acc-shades`} x1="20%" y1="0%" x2="80%" y2="100%">
          <stop offset="0%" stopColor="#7c5e48" stopOpacity="0.86" />
          <stop offset="100%" stopColor="#3c2b22" stopOpacity="0.92" />
        </linearGradient>
      ) : null}
      {ids.includes("bandaid") ? (
        <linearGradient id={`${uid}-acc-bandaid`} x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor="#f7cfc0" />
          <stop offset="100%" stopColor="#e5a793" />
        </linearGradient>
      ) : null}
    </defs>
  );
}
