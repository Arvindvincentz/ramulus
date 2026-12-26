// Original animal sculptures. Each part lives in the same 192-unit space.
// The small portrait and the articulated avatar share the same construction.
import type { CompanionColorPalette, CompanionSpeciesId } from "@ramulus/companion";
import type { CompanionEyeStyle, CompanionPoseState } from "@ramulus/core";
import { memo, type ReactNode } from "react";
import type { CompanionAnchors } from "./accessories.tsx";

export type { CompanionPoseState };

type Part = "all" | "earL" | "earR" | "head" | "face" | "sockets" | "eyes";
type Ear = "perk" | "lop" | "round" | "tuft" | "none";

function anatomy(
  earMotion: Ear,
  hingeX: number,
  hingeY: number,
  topY: number,
  headRx: number,
  eyeY: number,
  eyeDx: number,
  eyeR: number,
  earPlacement: "front" | "back" = "back",
) {
  const anchors: CompanionAnchors = {
    eyeY,
    eyeDx,
    eyeR,
    headRx,
    topY,
    earAccX: 96 + headRx * 0.69,
    earAccY: topY + 15,
    cheekX: 96 + eyeDx + 12,
    cheekY: Math.max(115, eyeY + 21),
    cupY: Math.max(105, eyeY),
  };
  return {
    anchors,
    earMotion,
    earPlacement,
    hasEars: earMotion !== "none",
    earLPivot: [hingeX, hingeY] as const,
    earRPivot: [192 - hingeX, hingeY] as const,
    headPivot: [96, 133] as const,
    eyeY,
  };
}

export const SPECIES_RIG_META = {
  ramulus: anatomy("perk", 54, 74, 46, 70, 105, 29, 11.3),
  shiba: anatomy("perk", 52, 75, 46, 70, 104, 30, 10),
  cat: anatomy("perk", 50, 77, 47, 69, 104, 31, 11.8),
  bunny: anatomy("lop", 52, 64, 43, 64, 103, 25, 10.8, "front"),
  hamster: anatomy("round", 48, 74, 47, 73, 101, 30, 10.3),
  lamb: anatomy("lop", 47, 91, 39, 68, 109, 27, 10.4),
  fox: anatomy("perk", 53, 74, 48, 70, 102, 31, 10.6),
  redpanda: anatomy("round", 48, 73, 47, 70, 106, 30, 10.2),
  bear: anatomy("round", 46, 68, 46, 68, 103, 30, 10.6),
  panda: anatomy("round", 47, 70, 45, 70, 104, 30, 10.3),
  koala: anatomy("round", 41, 91, 48, 63, 102, 30, 9.9),
  owl: anatomy("tuft", 51, 68, 48, 69, 100, 30, 13.3),
  capybara: anatomy("round", 48, 70, 46, 68, 98, 33, 8.9),
  otter: anatomy("round", 39, 90, 49, 69, 101, 31, 10.3),
  penguin: anatomy("tuft", 96, 55, 43, 65, 104, 28, 11.6),
  seal: anatomy("none", 0, 0, 46, 70, 100, 31, 11.6),
  frog: anatomy("none", 0, 0, 56, 72, 79, 37, 12.5),
} satisfies Record<CompanionSpeciesId, ReturnType<typeof anatomy>>;

interface Art {
  speciesId: CompanionSpeciesId;
  uid: string;
  p: CompanionColorPalette;
  pose: CompanionPoseState;
  eyeStyle?: CompanionEyeStyle;
}

const sides = [-1, 1] as const;
function mirrored(part: ReactNode) {
  return (
    <>
      {part}
      <g transform="translate(192 0) scale(-1 1)">{part}</g>
    </>
  );
}

function blend(a: string, b: string, t: number) {
  const rgb = [1, 3, 5].map((i) =>
    Math.round(Number.parseInt(a.slice(i, i + 2), 16) * (1 - t) + Number.parseInt(b.slice(i, i + 2), 16) * t),
  );
  return `rgb(${rgb.join(" ")})`;
}

// Broad skylight, a warm bounce at the chin, and a narrow turned edge.
// Author the lighting in the artwork so even a 20px menu icon keeps its volume.
function Paint({ uid, p, part }: { uid: string; p: CompanionColorPalette; part: Part }) {
  const all = part === "all";
  return (
    <defs>
      {all || part === "head" ? (
        <>
          <radialGradient id={`${uid}-fur`} cx=".38" cy=".26" r=".75" fx=".34" fy=".2">
            <stop stopColor={blend(p.coatLight, "#fff7e5", 0.26)} />
            <stop offset=".34" stopColor={p.coatLight} />
            <stop offset=".70" stopColor={p.coat} />
            <stop offset=".93" stopColor={p.coatDark} />
            <stop offset="1" stopColor={blend(p.coatDark, p.earInner, 0.31)} />
          </radialGradient>
          <radialGradient id={`${uid}-cream`} cx=".44" cy=".24" r=".79">
            <stop stopColor={blend(p.face, "#fff9e9", 0.34)} />
            <stop offset=".66" stopColor={p.face} />
            <stop offset=".95" stopColor={blend(p.face, p.coatDark, 0.24)} />
            <stop offset="1" stopColor={blend(p.face, p.blush, 0.17)} />
          </radialGradient>
          <radialGradient id={`${uid}-tip`} cx=".38" cy=".22" r=".78">
            <stop stopColor={blend(p.accent, "#ffefd9", 0.22)} />
            <stop offset=".64" stopColor={p.accent} />
            <stop offset="1" stopColor={blend(p.accent, p.eye, 0.25)} />
          </radialGradient>
          <radialGradient id={`${uid}-ear`} cx=".43" cy=".65" r=".70">
            <stop stopColor={blend(p.earInner, p.face, 0.32)} />
            <stop offset=".66" stopColor={p.earInner} />
            <stop offset="1" stopColor={blend(p.earInner, p.nose, 0.34)} />
          </radialGradient>
        </>
      ) : null}
      {all || part === "face" ? (
        <>
          <radialGradient id={`${uid}-blush`}>
            <stop stopColor={p.blush} stopOpacity=".99" />
            <stop offset=".54" stopColor={p.blush} stopOpacity=".64" />
            <stop offset="1" stopColor={p.blush} stopOpacity="0" />
          </radialGradient>
          <radialGradient id={`${uid}-snout`} cx=".4" cy=".3" r=".72">
            <stop stopColor={blend(p.face, "#fff9ed", 0.28)} />
            <stop offset=".64" stopColor={p.face} />
            <stop offset="1" stopColor={blend(p.face, p.nose, 0.2)} />
          </radialGradient>
          <radialGradient id={`${uid}-nose`} cx=".35" cy=".19" r=".83">
            <stop stopColor={blend(p.nose, "#fff1e6", 0.28)} />
            <stop offset=".57" stopColor={p.nose} />
            <stop offset="1" stopColor={blend(p.nose, p.eye, 0.47)} />
          </radialGradient>
        </>
      ) : null}
    </defs>
  );
}

function EarPiece({ speciesId: s, p, uid }: Art) {
  const fur = `url(#${uid}-fur)`,
    cream = `url(#${uid}-cream)`,
    tip = `url(#${uid}-tip)`,
    ear = `url(#${uid}-ear)`;
  const outline = { stroke: p.coatDark, strokeWidth: 1.4, strokeOpacity: 0.48 };
  if (s === "penguin")
    return (
      <g>
        <path d="M84 57Q78 33 95 22Q99 21 96 31L97 39Q116 23 120 30Q104 36 107 57" fill={fur} />
        <path d="M89 47 Q88 36 93 31" fill="none" stroke={p.coatLight} strokeWidth="3" strokeLinecap="round" />
      </g>
    );
  if (s === "bunny")
    return (
      <g>
        <path
          d="M63 61 C43 42 21 56 12 94 C4 128 11 154 30 157 C52 161 53 129 52 106 Q52 81 63 61"
          fill={fur}
          {...outline}
        />
        <path d="M38 71 C24 76 11 138 26 144 C38 149 43 122 42 100 Q41 86 46 77 Q48 68 38 71" fill={ear} />
        <path d="M22 84 Q30 58 50 61" fill="none" stroke="#fff" strokeWidth="5" strokeLinecap="round" opacity=".50" />
      </g>
    );
  if (s === "lamb")
    return (
      <g>
        <path d="M58 75 C39 71 7 77 8 92 Q12 119 30 118 C45 117 49 101 58 75" fill={fur} {...outline} />
        <path d="M43 86 Q12 81 18 98 Q28 124 43 86" fill={ear} />
      </g>
    );
  if (s === "owl") return <path d="M37 95 Q19 69 25 35 Q26 26 36 34 Q51 49 79 55Z" fill={fur} {...outline} />;
  if (s === "koala")
    return (
      <g>
        <path d="M59 88 C66 38 17 28 8 64 Q3 75 9 72 Q0 93 12 103 Q24 120 47 106Z" fill={fur} {...outline} />
        <ellipse cx="32" cy="80" rx="22" ry="25" fill={ear} />
        <path d="M47 63Q31 50 23 64L29 64Q18 70 18 82Q23 77 25 79Q21 88 26 94L44 92Z" fill={cream} />
      </g>
    );
  if (s === "ramulus" || s === "cat" || s === "shiba" || s === "fox" || s === "redpanda") {
    const point = s === "ramulus" || s === "fox";
    return (
      <g
        transform={
          s === "cat"
            ? "translate(0 7)"
            : s === "shiba"
              ? "translate(1 5)"
              : s === "redpanda"
                ? "translate(-3 7)"
                : undefined
        }
      >
        <path
          d={
            point
              ? "M39 102 C25 84 20 48 25 24 Q27 10 40 16 Q71 28 84 65Z"
              : "M36 95 C18 76 22 40 31 25 Q35 17 46 22 Q72 34 81 62Z"
          }
          fill={s === "redpanda" ? cream : fur}
          {...outline}
        />
        {s === "fox" ? <path d="M23 50 Q21 8 36 15 Q48 18 63 32 Q34 22 23 50" fill={tip} /> : null}
        <path
          d={point ? "M42 81 Q27 54 34 31 Q37 24 46 31 Q60 38 72 61Z" : "M42 76 C32 64 29 31 40 31 Q55 33 68 58Z"}
          fill={s === "redpanda" ? tip : ear}
        />
        <path
          d="M39 66L39 50Q47 52 51 57L50 47Q64 53 69 68L44 82Z"
          fill={s === "redpanda" ? fur : cream}
          opacity=".85"
        />
        <path
          d="M30 43Q29 18 44 24"
          stroke="#fff"
          strokeOpacity=".36"
          strokeWidth="3.5"
          strokeLinecap="round"
          fill="none"
        />
      </g>
    );
  }
  const small = s === "otter" || s === "capybara";
  const x = s === "otter" ? 34 : s === "capybara" ? 45 : 44;
  const y = s === "otter" ? 89 : s === "hamster" ? 64 : 57;
  const r = small ? 14 : s === "hamster" ? 22 : 25;
  return (
    <g transform={`translate(${x} ${y})`}>
      <circle r={r} fill={s === "panda" || s === "capybara" ? tip : fur} {...outline} />
      <circle r={r * 0.63} cy={r * 0.09} fill={s === "bear" ? tip : ear} />
      <path
        d={`M${-r * 0.57} ${-r * 0.5}q${r * 0.23} ${-r * 0.34} ${r * 0.62} ${-r * 0.24}`}
        stroke="#fff"
        strokeOpacity=".32"
        strokeLinecap="round"
        strokeWidth={r * 0.14}
        fill="none"
      />
    </g>
  );
}

// The head is a continuous painted surface. Patterns follow the projected
// cranium rather than sliding with the raised muzzle or the eyes.
function Skull({ speciesId: s, p, uid }: Art) {
  const fur = `url(#${uid}-fur)`,
    cream = `url(#${uid}-cream)`,
    tip = `url(#${uid}-tip)`;
  const { headRx, topY } = SPECIES_RIG_META[s].anchors;
  const outline = { stroke: p.coatDark, strokeOpacity: 0.43, strokeWidth: 1.5, strokeLinejoin: "round" as const };
  const shape = () => {
    switch (s) {
      case "ramulus":
      case "fox":
        return (
          <>
            <path
              d="M96 46 C134 46 155 68 158 93 Q160 100 171 101 Q171 110 163 115 Q166 120 174 121 C170 136 153 140 144 145 Q120 163 96 163 Q72 163 48 145 C39 140 22 136 18 121 Q26 120 29 115 Q21 110 21 101 Q32 100 34 93 C37 68 58 46 96 46Z"
              fill={fur}
              {...outline}
            />
            <path
              d="M23 123 Q35 123 43 110 Q50 91 64 91 Q81 89 96 108 Q111 89 128 91 Q142 91 149 110 Q157 123 169 123 Q163 135 141 143 Q116 161 96 161 Q76 161 51 143 Q29 135 23 123Z"
              fill={cream}
            />
            <path d="M67 54 Q73 39 95 35 Q91 39 91 42 Q108 32 123 45 Q114 43 111 48 Q92 45 67 54" fill={fur} />
            {s === "ramulus" ? (
              <>
                <path d="M96 57 C94 65 86 68 87 73 Q88 78 96 83 Q104 78 105 73 C106 68 98 65 96 57" fill={tip} />
                <path d="M96 64 Q95 69 91 73 L96 80 L101 73Z" fill="#83d9c1" />
                <path d="M96 66V78L91 73Z" fill="#e0fff3" />
                {mirrored(<path d="M72 68 Q84 69 85 79 Q75 79 72 68" fill={p.accent} opacity=".63" />)}
              </>
            ) : (
              mirrored(<path d="M54 87 Q58 73 77 79 Q72 89 54 87" fill={cream} />)
            )}
          </>
        );
      case "frog":
        return (
          <>
            <path
              d="M30 102 C10 34 81 27 96 65 C111 27 182 34 162 102 C185 129 159 165 96 165 C33 165 7 129 30 102Z"
              fill={fur}
              {...outline}
            />
            {mirrored(
              <g>
                <ellipse cx="59" cy="78" rx="29" ry="31" fill={fur} />
                <ellipse cx="59" cy="79" rx="21" ry="22" fill={cream} />
                <circle cx="36" cy="111" r="3" fill={p.accent} />
                <circle cx="45" cy="107" r="2" fill={p.accent} />
                <ellipse cx="90" cy="109" rx="1.9" ry="2.6" fill={p.coatDark} />
              </g>,
            )}
            <path d="M38 139 Q96 124 154 139 Q137 163 96 163 Q55 163 38 139" fill={cream} />
          </>
        );
      case "lamb":
        return (
          <>
            <ellipse cx="96" cy="110" rx="63" ry="54" fill={fur} {...outline} />
            {mirrored(
              <g>
                <circle cx="43" cy="108" r="19" fill={fur} />
                <circle cx="50" cy="130" r="20" fill={fur} />
                <circle cx="72" cy="146" r="19" fill={fur} />
              </g>,
            )}
            <ellipse cx="96" cy="111" rx="53" ry="48" fill={cream} />
            {mirrored(
              <g>
                <circle cx="47" cy="78" r="21" fill={fur} />
                <circle cx="63" cy="62" r="23" fill={fur} />
                <circle cx="72" cy="71" r="18" fill={fur} />
              </g>,
            )}
            <circle cx="97" cy="59" r="28" fill={fur} />
            <path
              d="M76 56 C80 35 113 36 113 57 C113 75 89 77 90 61 Q91 54 99 56"
              fill="none"
              stroke={p.coatDark}
              strokeWidth="4"
              opacity=".56"
              strokeLinecap="round"
            />
          </>
        );
      case "hamster":
        return (
          <>
            <path
              d="M96 47 C134 47 155 70 158 95 C184 116 164 159 131 157 Q96 170 61 157 C28 159 8 116 34 95 C37 70 58 47 96 47Z"
              fill={fur}
              {...outline}
            />
            <path
              d="M89 50 Q96 48 103 50 Q100 85 118 106 Q141 111 154 141 Q136 164 96 163 Q56 164 38 141 Q51 111 74 106 Q92 85 89 50"
              fill={cream}
            />
            {mirrored(<ellipse cx="57" cy="128" rx="32" ry="27" fill={cream} />)}
          </>
        );
      case "capybara":
        return (
          <>
            <path
              d="M96 46 C139 45 160 64 162 101 C169 138 158 161 122 164 Q96 168 70 164 C34 161 23 138 30 101 C32 64 53 45 96 46Z"
              fill={fur}
              {...outline}
            />
            <path d="M59 118Q63 98 96 96 Q129 98 133 118 Q140 157 96 162 Q52 157 59 118" fill={tip} opacity=".63" />
          </>
        );
      case "penguin":
        return (
          <>
            <path
              d="M96 43 C137 43 157 72 158 104 Q177 167 96 166 Q15 167 34 104 C35 72 55 43 96 43"
              fill={fur}
              {...outline}
            />
            <path d="M96 91 C62 47 37 96 39 120 Q42 160 96 162 Q150 160 153 120 C155 96 130 47 96 91Z" fill={cream} />
            {mirrored(
              <ellipse
                cx="43"
                cy="131"
                rx="10"
                ry="17"
                transform="rotate(-33 43 131)"
                fill={p.coatDark}
                opacity=".68"
              />,
            )}
          </>
        );
      default:
        return (
          <path
            d={`M96 ${topY} C${96 + headRx * 0.67} ${topY} ${96 + headRx} 76 ${96 + headRx} 111 C${96 + headRx} 146 133 165 96 165 C59 165 ${96 - headRx} 146 ${96 - headRx} 111 C${96 - headRx} 76 ${96 - headRx * 0.67} ${topY} 96 ${topY} Z`}
            fill={fur}
            {...outline}
          />
        );
    }
  };
  const markings = () => {
    switch (s) {
      case "shiba":
        return (
          <>
            <path
              d="M29 115 Q56 126 76 112 Q96 98 116 112 Q136 126 163 115 Q155 160 96 163 Q37 160 29 115"
              fill={cream}
            />
            {mirrored(<ellipse cx="63" cy="79" rx="11" ry="6.5" transform="rotate(-14 63 79)" fill={cream} />)}
          </>
        );
      case "cat":
        return (
          <>
            <path d="M82 49 Q96 43 110 49 L101 78 Q96 86 91 78Z" fill={tip} />
            {mirrored(
              <g>
                <path d="M55 59Q61 54 68 53 L78 72 Q82 88 69 76Z" fill={tip} />
                <path
                  d="M32 87 Q27 99 28 105 L46 98 Q51 89 32 87 M28 113 Q29 123 33 130 L48 117 Q51 109 28 113"
                  fill={tip}
                />
              </g>,
            )}
            <path
              d="M50 148 C44 132 58 125 75 120 Q96 90 117 120 C134 125 148 132 142 148 Q96 180 50 148"
              fill={cream}
            />
          </>
        );
      case "redpanda":
        return (
          <>
            <path d="M33 112 Q74 106 96 126 Q118 106 159 112 Q146 160 96 164 Q46 160 33 112" fill={tip} />
            {mirrored(
              <g>
                <path d="M33 101 Q43 80 58 92 Q41 120 67 149 Q34 137 33 101" fill={cream} />
                <path d="M51 105 C54 84 78 88 83 117 Q65 113 60 129Z" fill={tip} />
                <path d="M54 86Q54 71 77 74Q78 86 54 86" fill={cream} />
              </g>,
            )}
          </>
        );
      case "panda":
        return mirrored(<ellipse cx="65" cy="104" rx="21" ry="25" transform="rotate(26 65 104)" fill={tip} />);
      case "owl":
        return (
          <>
            <path d="M96 84 C81 56 27 65 30 104 Q29 140 96 160 Q163 140 162 104 C165 65 111 56 96 84" fill={cream} />
            {mirrored(
              <g>
                <circle cx="66" cy="100" r="29" fill={tip} opacity=".8" />
                <circle cx="66" cy="100" r="25" fill={cream} />
                <path d="M48 53 Q73 56 91 83 L80 77 L81 83 Q65 70 48 53Z" fill={tip} />
                <path d="M75 137L81 142L87 137" stroke={p.accent} fill="none" strokeWidth="4" strokeLinecap="round" />
              </g>,
            )}
          </>
        );
      case "otter":
        return (
          <>
            <path
              d="M31 128 Q50 112 77 114 L96 108 L115 114 Q142 112 161 128 Q135 166 96 164 Q57 166 31 128Z"
              fill={cream}
            />
            {mirrored(<path d="M46 86 Q54 74 69 77 L77 84 Q58 82 46 86" fill={p.face} />)}
          </>
        );
      case "koala":
        return (
          <>
            <path d="M52 141 Q93 119 140 141 Q130 164 96 164 Q62 164 52 141Z" fill={cream} />
            <path d="M73 56Q85 39 100 38L94 47Q107 38 120 45L108 54" fill={fur} />
          </>
        );
      case "bunny":
        return <ellipse cx="96" cy="128" rx="42" ry="32" fill={cream} opacity=".68" />;
      case "seal":
        return mirrored(
          <g fill={p.accent} opacity=".65">
            <ellipse cx="60" cy="72" rx="6" ry="4" transform="rotate(-30 60 72)" />
            <circle cx="48" cy="83" r="3.6" />
            <circle cx="72" cy="66" r="2.8" />
          </g>,
        );
      case "bear":
        return mirrored(<ellipse cx="62" cy="80" rx="8.5" ry="4" fill={tip} transform="rotate(-14 62 80)" />);
      default:
        return null;
    }
  };
  return (
    <g className="companion-svg-head">
      {shape()}
      {markings()}
    </g>
  );
}

function Expression({ speciesId: s, p, uid, pose }: Art) {
  const { eyeY, eyeDx } = SPECIES_RIG_META[s].anchors;
  const happy = pose === "wave" || pose === "celebrate";
  const sad = pose === "failed";
  const asleep = pose === "sleeping";
  const ink = p.eye;
  const snout = `url(#${uid}-snout)`;
  const nose = `url(#${uid}-nose)`;
  const bird = s === "owl" || s === "penguin";
  const aquatic = s === "otter" || s === "seal";
  const muzzle =
    s === "koala" ? 114 : s === "capybara" ? 116 : s === "frog" ? 118 : s === "lamb" ? 119 : bird ? 114 : eyeY + 12;
  const blushX = s === "bunny" ? 35 : s === "frog" ? 48 : eyeDx + 11;
  const blushY = s === "frog" ? 119 : s === "owl" ? 126 : eyeY + 20;
  const grin = s === "shiba" || s === "bear" || s === "capybara" || s === "koala" || s === "lamb";
  const mouth = s === "koala" ? 21 : s === "capybara" ? 22 : s === "frog" ? 5 : bird ? 3 : 12;
  const lip = {
    stroke: ink,
    strokeWidth: 3.3,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    fill: "none",
  };

  function mouthShape() {
    if (sad) return <path d="M-10 6 Q0 -4 10 6" {...lip} />;
    if (asleep) return <path d="M-6 2 Q0 6 6 2" {...lip} opacity=".8" />;
    if (pose === "thinking" || pose === "waiting")
      return <ellipse cy="4" rx={pose === "waiting" ? 4 : 3.4} ry={pose === "waiting" ? 5 : 3.6} fill={ink} />;
    if (happy || s === "shiba" || s === "frog")
      return (
        <g transform={happy ? "scale(1.18)" : "scale(.84)"}>
          <path
            d="M-12 0 Q0 5 12 0 C10 17 -10 17 -12 0Z"
            fill={ink}
            stroke={ink}
            strokeWidth="2.4"
            strokeLinejoin="round"
          />
          <path d="M-7 7 Q0 3 7 7 C4 14 -4 14 -7 7" fill="#f19498" />
        </g>
      );
    return (
      <>
        {s === "hamster" || s === "bunny" ? (
          <rect x="-4.5" y="1" width="9" height="7" rx="3" fill="#fff" stroke={p.coatDark} strokeWidth="1" />
        ) : null}
        {grin ? <path d="M-9 1 Q0 9 9 1" {...lip} /> : <path d="M-11 1 Q-5 8 0 0 Q5 8 11 1" {...lip} />}
      </>
    );
  }
  return (
    <g className="companion-svg-face">
      {sides.map((side) => (
        <g key={side} transform={`translate(${96 + side * blushX} ${blushY})`} opacity={asleep ? 0.53 : 1}>
          <ellipse rx={happy ? 19 : 16} ry={happy ? 11.5 : 9.6} fill={`url(#${uid}-blush)`} />
          <path
            d="M-4 1l2 -3M2 1l2 -3"
            fill="none"
            stroke="#fff6ef"
            strokeWidth="2.1"
            strokeLinecap="round"
            opacity=".76"
          />
        </g>
      ))}
      {s === "cat" || aquatic
        ? mirrored(
            <g stroke={p.nose} strokeLinecap="round" opacity=".68" strokeWidth="2.2">
              <path
                d={
                  s === "cat"
                    ? "M49 120L19 115 M47 127L17 130 M52 133L27 143"
                    : "M70 123Q46 117 28 122 M70 130Q50 128 25 138 M69 135Q48 137 38 147"
                }
                fill="none"
              />
            </g>,
          )
        : null}
      <g transform={`translate(96 ${muzzle})`}>
        {bird ? (
          <>
            <path d="M-12 0 Q0 -12 12 0 Q0 21 -12 0" fill={p.eye} opacity=".23" transform="translate(0 3)" />
            <path
              d={
                s === "owl"
                  ? "M-10 -2 Q0 -13 10 -2 Q9 6 0 14 Q-9 6 -10 -2"
                  : "M-16 1 Q0 -15 16 1 Q12 12 0 12 Q-12 12 -16 1"
              }
              fill={nose}
            />
            <path d="M-6 -2 Q-3 -5 1 -4" fill="none" stroke="#fff3c0" strokeLinecap="round" strokeWidth="2.9" />
            <path
              d={happy ? "M-8 3 Q0 5 8 3 Q0 15 -8 3" : "M-8 2 Q0 7 8 2"}
              fill={happy ? p.eye : "none"}
              stroke={p.eye}
              strokeOpacity=".65"
              strokeWidth="1.6"
              strokeLinecap="round"
            />
          </>
        ) : (
          <>
            {s === "capybara" ? (
              <ellipse cy="10" rx="29" ry="25" fill={snout} opacity=".58" />
            ) : s === "koala" || s === "frog" ? null : aquatic ? (
              <>
                <ellipse cx="-10" cy="8" rx="17" ry="13.5" fill={snout} />
                <ellipse cx="10" cy="8" rx="17" ry="13.5" fill={snout} />
                {sides.map((side) => (
                  <g key={side} fill={p.nose} opacity=".65" transform={`scale(${side} 1)`}>
                    <circle cx="14" cy="6" r="1.55" />
                    <circle cx="19" cy="10" r="1.2" />
                    <circle cx="14" cy="13" r="1.3" />
                  </g>
                ))}
              </>
            ) : (
              <ellipse cy="8" rx={grin ? 25 : 21} ry={grin ? 21 : 17} fill={snout} />
            )}
            {s === "frog" ? null : s === "koala" ? (
              <>
                <path d="M-12 4 C-12 -24 12 -24 12 4 Q12 16 0 15 Q-12 16 -12 4" fill={nose} />
                <ellipse cx="-4" cy="-6" rx="3" ry="5" fill="#fff" opacity=".38" />
              </>
            ) : s === "capybara" ? (
              <>
                <ellipse rx="17" ry="10.5" fill={nose} />
                {sides.map((side) => (
                  <ellipse key={side} cx={side * 8} cy="1" rx="2.6" ry="4" fill={p.eye} />
                ))}
              </>
            ) : (
              <g
                transform={
                  s === "bunny" || s === "cat" || s === "lamb"
                    ? "scale(.76)"
                    : grin || aquatic
                      ? "scale(1.14)"
                      : "scale(1)"
                }
              >
                <path d="M0 6 V11" {...lip} strokeWidth="2.3" />
                <path
                  d="M-8 -1 C-9 -8 9 -8 8 -1 Q7 4 0 7 Q-7 4 -8 -1"
                  fill={s === "bunny" || s === "cat" ? blend(p.blush, p.nose, 0.4) : nose}
                />
                <ellipse cx="-2.9" cy="-2.6" rx="3.1" ry="1.45" fill="#fff" opacity=".6" />
              </g>
            )}
            <g transform={`translate(0 ${mouth})`}>{mouthShape()}</g>
          </>
        )}
      </g>
    </g>
  );
}

function Eyes({ speciesId: s, p, uid, pose, eyeStyle = "default", sockets }: Art & { sockets: boolean }) {
  const { eyeY: y, eyeDx: dx, eyeR: r } = SPECIES_RIG_META[s].anchors;
  const sleeping = pose === "sleeping",
    happy = pose === "celebrate" || pose === "wave";
  if (sockets && (sleeping || happy)) return null;
  const relaxed =
    (eyeStyle === "calm" || (s === "capybara" && eyeStyle === "default")) && (pose === "idle" || pose === "thinking");
  const ry =
    r * (relaxed ? 0.57 : eyeStyle === "gentle" ? 0.93 : pose === "listening" ? 1.16 : pose === "running" ? 1 : 1.07);
  const iris =
    s === "ramulus" ? "#66bfb8" : s === "seal" || s === "penguin" ? "#84bce7" : s === "frog" ? "#b4e986" : "#eda667";
  const stroke = s === "panda" ? p.face : p.eye;
  return (
    <g className={sockets ? "companion-svg-sockets" : "companion-svg-eyes"}>
      {sockets ? (
        <defs>
          <radialGradient id={`${uid}-socket`} cx=".47" cy=".62" r=".69">
            <stop stopColor="#fff" />
            <stop offset=".72" stopColor="#fffaf4" />
            <stop offset="1" stopColor={blend(p.eye, p.coat, 0.65)} />
          </radialGradient>
        </defs>
      ) : (
        <defs>
          <linearGradient id={`${uid}-iris`} x2="0" y2="1">
            <stop stopColor={blend(p.eye, "#161628", 0.42)} />
            <stop offset=".62" stopColor={p.eye} />
            <stop offset="1" stopColor={blend(p.eye, iris, 0.88)} />
          </linearGradient>
          <radialGradient id={`${uid}-shine`} cx=".38" cy="0" r=".94">
            <stop stopColor="#fff" stopOpacity=".52" />
            <stop offset=".83" stopColor="#fff" stopOpacity="0" />
          </radialGradient>
        </defs>
      )}
      {sides.map((side) => {
        const x = 96 + side * dx;
        if (sleeping || happy)
          return (
            <g key={side} transform={`translate(${x} ${y})`}>
              <path
                d={happy ? "M-11 3 Q0 -11 11 3" : "M-11 0 Q0 10 11 0"}
                fill="none"
                stroke={stroke}
                strokeWidth={happy ? 4.6 : 3.6}
                strokeLinecap="round"
              />
              {pose === "celebrate" ? (
                <path
                  d="M0 -5L1.7 -1.7L5 0L1.7 1.7L0 5L-1.7 1.7L-5 0L-1.7 -1.7Z"
                  transform={`translate(${side * 14} -8)`}
                  fill="#efb343"
                />
              ) : null}
            </g>
          );
        if (sockets)
          return (
            <g key={side} transform={`translate(${x} ${y})`}>
              <ellipse
                rx={r + 2.8}
                ry={ry + 2.7}
                fill={`url(#${uid}-socket)`}
                stroke={p.nose}
                strokeWidth="1.5"
                strokeOpacity=".18"
              />
              {pose === "failed" || pose === "thinking" || pose === "waiting" || pose === "listening" ? (
                <path
                  d={pose === "failed" ? "M-8 2 Q0 1 7 -5" : "M-7 0 Q0 -5 7 -1"}
                  transform={`translate(0 ${-ry - 7 - (side === 1 && pose === "thinking" ? 5 : 0)}) scale(${-side} 1)`}
                  stroke={stroke}
                  strokeLinecap="round"
                  fill="none"
                  opacity=".77"
                  strokeWidth="3"
                />
              ) : null}
            </g>
          );
        return (
          <g key={side} transform={`translate(${x} ${y})`}>
            <ellipse rx={r} ry={ry} fill={`url(#${uid}-iris)`} stroke={p.eye} strokeWidth="1.15" />
            <ellipse cy={-ry * 0.09} rx={r * 0.72} ry={ry * 0.76} fill={blend(p.eye, "#0c0b1d", 0.48)} />
            <ellipse cy={-ry * 0.45} rx={r * 0.87} ry={ry * 0.51} fill={`url(#${uid}-shine)`} />
            {eyeStyle === "starry" ? (
              <path d="M0 -6Q1 -1 6 0Q1 1 0 6Q-1 1 -6 0Q-1 -1 0 -6" transform="translate(-2 -2)" fill="#fff" />
            ) : (
              <ellipse cx={-r * 0.31} cy={-ry * 0.37} rx={r * 0.33} ry={ry * 0.29} fill="#fff" />
            )}
            <circle cx={r * 0.4} cy={ry * 0.23} r={r * 0.15} fill="#fff" opacity=".96" />
            {pose === "failed" ? (
              <ellipse cy={ry * 0.6} rx={r * 0.68} ry={ry * 0.29} fill="#acdfff" opacity=".82" />
            ) : null}
          </g>
        );
      })}
    </g>
  );
}

export const SpeciesArtwork = memo(function SpeciesArtwork({ layer = "all", ...art }: Art & { layer?: Part }) {
  const meta = SPECIES_RIG_META[art.speciesId];
  if (layer === "eyes" || layer === "sockets") return <Eyes {...art} sockets={layer === "sockets"} />;
  const ears = (which: "front" | "back") =>
    meta.hasEars && meta.earPlacement === which ? (
      <>
        {layer === "all" || layer === "earL" ? (
          <g className="companion-svg-ear-l">
            <EarPiece {...art} />
          </g>
        ) : null}
        {art.speciesId !== "penguin" && (layer === "all" || layer === "earR") ? (
          <g className="companion-svg-ear-r" transform="translate(192 0) scale(-1 1)">
            <EarPiece {...art} />
          </g>
        ) : null}
      </>
    ) : null;
  return (
    <>
      {layer === "earL" || layer === "earR" ? null : <Paint {...art} part={layer} />}
      {ears("back")}
      {layer === "all" || layer === "head" ? <Skull {...art} /> : null}
      {ears("front")}
      {layer === "all" || layer === "face" ? <Expression {...art} /> : null}
      {layer === "all" ? (
        <>
          <Eyes {...art} sockets />
          <Eyes {...art} sockets={false} />
        </>
      ) : null}
    </>
  );
});
