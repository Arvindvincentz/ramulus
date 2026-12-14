// Architectural editorial vector illustrations for Ramulus empty states.
// Every scene uses Workbench semantic CSS tokens so it harmonizes across all 6 palettes
// in light and dark appearance, native window translucency, and every zoom level.
import { DEFAULT_COMPANION_APPEARANCE } from "@ramulus/core";
import { type JSX, useId } from "react";
import { BRAND_MARK_BRANCH_PATH } from "../brand-mark.ts";
import { CompanionAvatar } from "../companion/CompanionAvatar.tsx";
import { CompanionEmptyEmblem } from "../companion/CompanionEmptyArt.tsx";
import { resolveCompanionFromList } from "../companion/companion-ref.ts";
import { useOptionalHostTree } from "../host.tsx";

export type EmptyScene =
  | "stage"
  | "agent-tree"
  | "changes-clean"
  | "changes-nogit"
  | "files"
  | "search"
  | "conversation"
  | "companion"
  | "companion-matters"
  | "plans"
  | "spec"
  | "spec-files"
  | "history"
  | "library"
  | "terminal"
  | "offline"
  | "error";

export type EmptyTone = "brand" | "accepted" | "attention" | "error";

interface SceneProps {
  uid: string;
}

/** Shared architectural studio defs: subtle radial light, glass plate, raised paper, recessed tray, accent glaze, and contact shadow. */
function SceneDefs({ uid }: SceneProps) {
  return (
    <defs>
      <radialGradient id={`${uid}-aura`} cx="50%" cy="46%" r="54%">
        <stop offset="0%" stopColor="var(--es-accent)" stopOpacity="0.1" />
        <stop offset="58%" stopColor="var(--es-accent)" stopOpacity="0.03" />
        <stop offset="100%" stopColor="var(--es-accent)" stopOpacity="0" />
      </radialGradient>
      <linearGradient id={`${uid}-plate`} x1="12%" y1="6%" x2="88%" y2="96%">
        <stop offset="0%" stopColor="var(--es-back-top)" stopOpacity="0.65" />
        <stop offset="100%" stopColor="var(--inset)" stopOpacity="0.28" />
      </linearGradient>
      <linearGradient id={`${uid}-card`} x1="0%" y1="0%" x2="0%" y2="100%">
        <stop offset="0%" stopColor="var(--raised)" stopOpacity="1" />
        <stop offset="100%" stopColor="var(--es-card-bottom)" stopOpacity="1" />
      </linearGradient>
      <linearGradient id={`${uid}-back`} x1="0%" y1="0%" x2="100%" y2="100%">
        <stop offset="0%" stopColor="var(--es-back-top)" stopOpacity="1" />
        <stop offset="100%" stopColor="var(--inset)" stopOpacity="1" />
      </linearGradient>
      <linearGradient id={`${uid}-accent`} x1="0%" y1="0%" x2="100%" y2="100%">
        <stop offset="0%" stopColor="var(--es-accent)" stopOpacity="0.95" />
        <stop offset="100%" stopColor="var(--es-accent)" stopOpacity="0.72" />
      </linearGradient>
      <radialGradient id={`${uid}-shadow`} cx="50%" cy="50%" r="50%">
        <stop offset="0%" stopColor="var(--text)" stopOpacity="0.11" />
        <stop offset="62%" stopColor="var(--text)" stopOpacity="0.035" />
        <stop offset="100%" stopColor="var(--text)" stopOpacity="0" />
      </radialGradient>
    </defs>
  );
}

/** Architectural studio drafting backdrop: quiet tonal glow, subtle squircle guide plate, hairline horizon, and grounded shadow. */
function StudioBackdrop({
  uid,
  shadowY = 128,
  shadowRx = 58,
  guide = "frame",
}: {
  uid: string;
  shadowY?: number;
  shadowRx?: number;
  guide?: "frame" | "orbit";
}) {
  return (
    <g className="es-art-bg">
      <ellipse cx="100" cy="74" rx="86" ry="56" fill={`url(#${uid}-aura)`} />
      {guide === "orbit" ? (
        <>
          <circle
            cx="100"
            cy="74"
            r="56"
            fill={`url(#${uid}-plate)`}
            stroke="var(--es-hairline)"
            strokeOpacity="0.75"
            strokeWidth="1"
          />
          <circle
            cx="100"
            cy="74"
            r="44"
            fill="none"
            stroke="var(--es-hairline)"
            strokeOpacity="0.5"
            strokeWidth="0.9"
          />
        </>
      ) : (
        <>
          <rect
            x="28"
            y="22"
            width="144"
            height="104"
            rx="28"
            fill={`url(#${uid}-plate)`}
            stroke="var(--es-hairline)"
            strokeOpacity="0.7"
            strokeWidth="1"
          />
          {/* Minimal precision drafting hairlines */}
          <line x1="16" y1="74" x2="24" y2="74" stroke="var(--es-hairline)" strokeWidth="1" strokeLinecap="round" />
          <line x1="176" y1="74" x2="184" y2="74" stroke="var(--es-hairline)" strokeWidth="1" strokeLinecap="round" />
        </>
      )}
      <ellipse cx="100" cy={shadowY} rx={shadowRx} ry="7.5" fill={`url(#${uid}-shadow)`} />
    </g>
  );
}

function StageScene({ uid }: SceneProps) {
  return (
    <>
      <StudioBackdrop uid={uid} shadowY={129} shadowRx={64} />
      {/* Studio split-pane frame */}
      <g className="es-art-back">
        <rect
          x="36"
          y="35"
          width="124"
          height="84"
          rx="16"
          fill={`url(#${uid}-back)`}
          stroke="var(--es-stroke)"
          strokeWidth="1.2"
        />
        <line x1="37" y1="53" x2="159" y2="53" stroke="var(--es-hairline)" strokeWidth="1" />
        {/* Clean window header tabs */}
        <rect x="46" y="41.5" width="28" height="5.5" rx="2.75" fill="var(--text)" opacity="0.24" />
        <rect x="78" y="41.5" width="18" height="5.5" rx="2.75" fill="var(--es-muted)" opacity="0.3" />
        {/* Left pane drop slot */}
        <rect
          x="45"
          y="61"
          width="50"
          height="49"
          rx="10"
          fill="var(--es-accent)"
          fillOpacity="0.045"
          stroke="var(--es-accent)"
          strokeOpacity="0.38"
          strokeWidth="1.15"
          strokeDasharray="3 3"
        />
        <path
          d="M70 80V91M64.5 85.5H75.5"
          stroke="var(--es-accent)"
          strokeWidth="1.45"
          strokeLinecap="round"
          opacity="0.72"
        />
        {/* Right pane structural lines */}
        <rect
          x="102"
          y="61"
          width="49"
          height="49"
          rx="10"
          fill={`url(#${uid}-card)`}
          stroke="var(--es-hairline)"
          strokeWidth="1"
        />
        <rect x="110" y="71" width="30" height="4" rx="2" fill="var(--text)" opacity="0.45" />
        <rect x="110" y="80" width="24" height="3.2" rx="1.6" fill="var(--es-muted)" opacity="0.42" />
        <rect x="110" y="88" width="28" height="3.2" rx="1.6" fill="var(--es-muted)" opacity="0.28" />
      </g>
      {/* Floating glass tab pill settling into stage */}
      <g className="es-art-float">
        <rect
          x="104"
          y="24"
          width="66"
          height="30"
          rx="12"
          fill={`url(#${uid}-card)`}
          stroke="var(--es-stroke)"
          strokeWidth="1.2"
        />
        <rect x="105" y="25" width="64" height="28" rx="11" fill="none" stroke="var(--es-rim)" strokeWidth="1" />
        <circle cx="117" cy="39" r="4.5" fill="var(--es-accent)" fillOpacity="0.14" />
        <circle cx="117" cy="39" r="2" fill="var(--es-accent)" />
        <rect x="126" y="35.5" width="29" height="3.4" rx="1.7" fill="var(--text)" opacity="0.64" />
        <rect x="126" y="42" width="18" height="2.8" rx="1.4" fill="var(--secondary)" opacity="0.38" />
      </g>
    </>
  );
}

function AgentTreeScene({ uid }: SceneProps) {
  return (
    <>
      <StudioBackdrop uid={uid} shadowY={129} shadowRx={56} />
      {/* Precision hierarchy connectors */}
      <g className="es-art-back">
        <path
          d="M68 58V94C68 100.5 72.5 105 79 105H92"
          fill="none"
          stroke="var(--es-accent)"
          strokeOpacity="0.46"
          strokeWidth="1.4"
          strokeLinecap="round"
        />
        <path
          d="M68 74C68 79.5 72.5 83 78.5 83H92"
          fill="none"
          stroke="var(--es-stroke-strong)"
          strokeOpacity="0.58"
          strokeWidth="1.3"
          strokeLinecap="round"
        />
      </g>
      {/* Supervisor root card */}
      <g className="es-art-main">
        <rect
          x="44"
          y="30"
          width="104"
          height="31"
          rx="13"
          fill={`url(#${uid}-card)`}
          stroke="var(--es-stroke)"
          strokeWidth="1.2"
        />
        <rect x="45" y="31" width="102" height="29" rx="12" fill="none" stroke="var(--es-rim)" strokeWidth="1" />
        <circle cx="61" cy="45.5" r="7" fill="var(--es-accent)" fillOpacity="0.14" />
        <circle cx="61" cy="45.5" r="3" fill="var(--es-accent)" />
        <rect x="74" y="40.5" width="48" height="4" rx="2" fill="var(--text)" opacity="0.68" />
        <rect x="74" y="48" width="30" height="3" rx="1.5" fill="var(--secondary)" opacity="0.38" />
      </g>
      {/* Delegated worker rows */}
      <g className="es-art-float">
        <rect
          x="92"
          y="71"
          width="68"
          height="24"
          rx="10"
          fill={`url(#${uid}-card)`}
          stroke="var(--es-stroke)"
          strokeWidth="1.15"
        />
        <rect x="93" y="72" width="66" height="22" rx="9" fill="none" stroke="var(--es-rim)" strokeWidth="0.9" />
        <circle cx="104" cy="83" r="3.4" fill="var(--es-accent)" opacity="0.7" />
        <rect x="113" y="81" width="35" height="3.6" rx="1.8" fill="var(--text)" opacity="0.52" />

        <rect
          x="92"
          y="99"
          width="60"
          height="21"
          rx="10"
          fill={`url(#${uid}-back)`}
          stroke="var(--es-stroke)"
          strokeWidth="1.1"
          strokeDasharray="3 3"
        />
        <circle cx="104" cy="109.5" r="2.8" fill="none" stroke="var(--es-accent)" strokeWidth="1.3" opacity="0.65" />
        <rect x="113" y="107.8" width="27" height="3.2" rx="1.6" fill="var(--secondary)" opacity="0.36" />
      </g>
    </>
  );
}

function ChangesCleanScene({ uid }: SceneProps) {
  return (
    <>
      <StudioBackdrop uid={uid} shadowY={129} shadowRx={50} guide="orbit" />
      {/* Balanced clean working-tree sheet */}
      <g className="es-art-main">
        <rect
          x="58"
          y="40"
          width="84"
          height="70"
          rx="20"
          fill={`url(#${uid}-card)`}
          stroke="var(--es-stroke)"
          strokeWidth="1.2"
        />
        <rect x="59" y="41" width="82" height="68" rx="19" fill="none" stroke="var(--es-rim)" strokeWidth="1" />
        <rect x="75" y="86" width="50" height="3.6" rx="1.8" fill="var(--es-muted)" opacity="0.45" />
        <rect x="84" y="95" width="32" height="3" rx="1.5" fill="var(--es-muted)" opacity="0.28" />
      </g>
      {/* Poised circular verification seal */}
      <g className="es-art-float">
        <circle
          cx="100"
          cy="60"
          r="16.5"
          fill="var(--es-accent)"
          fillOpacity="0.12"
          stroke="var(--es-accent)"
          strokeOpacity="0.72"
          strokeWidth="1.4"
        />
        <path
          d="M93.2 60.4L97.8 65L107.2 55.4"
          fill="none"
          stroke="var(--es-accent)"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </g>
    </>
  );
}

function ChangesNoGitScene({ uid }: SceneProps) {
  return (
    <>
      <StudioBackdrop uid={uid} shadowY={129} shadowRx={54} />
      <g className="es-art-main">
        <path
          d="M50 53C50 46.8 55 42 61.2 42H84C87.2 42 90.2 43.4 92.2 45.8L96 50.2C97.4 51.8 99.4 52.8 101.6 52.8H135.8C142 52.8 147 57.8 147 64V101C147 107.2 142 112.2 135.8 112.2H61.2C55 112.2 50 107.2 50 101V53Z"
          fill={`url(#${uid}-card)`}
          stroke="var(--es-stroke)"
          strokeWidth="1.2"
        />
        <rect x="64" y="68" width="46" height="3.8" rx="1.9" fill="var(--text)" opacity="0.34" />
        <rect x="64" y="78" width="32" height="3.2" rx="1.6" fill="var(--es-muted)" opacity="0.32" />
      </g>
      {/* Floating unbranched repository badge */}
      <g className="es-art-float">
        <circle cx="139" cy="54" r="15.5" fill={`url(#${uid}-card)`} stroke="var(--es-stroke)" strokeWidth="1.2" />
        <circle cx="134" cy="49" r="2.5" fill="none" stroke="var(--secondary)" strokeWidth="1.4" />
        <circle cx="134" cy="60" r="2.5" fill="none" stroke="var(--secondary)" strokeWidth="1.4" />
        <line x1="134" y1="51.5" x2="134" y2="57.5" stroke="var(--secondary)" strokeWidth="1.4" />
        <path
          d="M136.5 50.5C142 50.5 144 53.5 144 56.5"
          fill="none"
          stroke="var(--es-accent)"
          strokeWidth="1.35"
          strokeLinecap="round"
          strokeDasharray="2.2 2.4"
        />
      </g>
    </>
  );
}

function FilesScene({ uid }: SceneProps) {
  return (
    <>
      <StudioBackdrop uid={uid} shadowY={130} shadowRx={56} />
      {/* Architectural folio back */}
      <g className="es-art-back">
        <path
          d="M46 53C46 46.8 51 42 57.2 42H83C86.4 42 89.6 43.6 91.8 46.4L95.4 51C96.8 52.8 99 53.8 101.3 53.8H142.8C149 53.8 154 58.8 154 65V104C154 110.2 149 115.2 142.8 115.2H57.2C51 115.2 46 110.2 46 104V53Z"
          fill={`url(#${uid}-back)`}
          stroke="var(--es-stroke)"
          strokeWidth="1.15"
        />
      </g>
      {/* Crisp stationery insert */}
      <g className="es-art-float">
        <rect
          x="64"
          y="32"
          width="72"
          height="52"
          rx="12"
          fill={`url(#${uid}-card)`}
          stroke="var(--es-stroke)"
          strokeWidth="1.15"
        />
        <rect x="65" y="33" width="70" height="50" rx="11" fill="none" stroke="var(--es-rim)" strokeWidth="0.9" />
        <rect x="76" y="44" width="32" height="3.6" rx="1.8" fill="var(--es-accent)" opacity="0.55" />
        <rect x="76" y="53" width="46" height="3" rx="1.5" fill="var(--es-muted)" opacity="0.4" />
        <rect x="76" y="61" width="36" height="3" rx="1.5" fill="var(--es-muted)" opacity="0.26" />
      </g>
      {/* Front architectural pocket */}
      <g className="es-art-main">
        <path
          d="M44 71C44 65.8 48.2 61.5 53.5 61.5H146.5C151.8 61.5 156 65.8 156 71L152.8 104.5C152.1 110.6 147 115.2 140.8 115.2H59.2C53 115.2 47.9 110.6 47.2 104.5L44 71Z"
          fill={`url(#${uid}-card)`}
          stroke="var(--es-stroke)"
          strokeWidth="1.2"
        />
        <line x1="56" y1="63" x2="144" y2="63" stroke="var(--es-rim)" strokeWidth="1" strokeLinecap="round" />
        <rect x="85" y="86" width="30" height="3.6" rx="1.8" fill="var(--es-muted)" opacity="0.34" />
      </g>
    </>
  );
}

function SearchScene({ uid }: SceneProps) {
  return (
    <>
      <StudioBackdrop uid={uid} shadowY={130} shadowRx={54} />
      {/* Indexed sheet strata */}
      <g className="es-art-back" transform="rotate(-3 94 76)">
        <rect
          x="50"
          y="34"
          width="82"
          height="80"
          rx="16"
          fill={`url(#${uid}-back)`}
          stroke="var(--es-stroke)"
          strokeWidth="1.15"
        />
        <rect x="64" y="49" width="40" height="3.8" rx="1.9" fill="var(--text)" opacity="0.36" />
        <rect x="64" y="60" width="52" height="3.2" rx="1.6" fill="var(--es-muted)" opacity="0.34" />
        <rect x="64" y="70" width="34" height="3.2" rx="1.6" fill="var(--es-muted)" opacity="0.26" />
        <rect x="64" y="84" width="44" height="3.2" rx="1.6" fill="var(--es-muted)" opacity="0.2" />
      </g>
      {/* Precision optical loupe */}
      <g className="es-art-float">
        <line
          x1="125"
          y1="90"
          x2="144"
          y2="109"
          stroke="var(--es-stroke-strong)"
          strokeWidth="5.5"
          strokeLinecap="round"
        />
        <line x1="125" y1="90" x2="144" y2="109" stroke="var(--raised)" strokeWidth="2.4" strokeLinecap="round" />
        <circle
          cx="108"
          cy="73"
          r="24"
          fill={`url(#${uid}-card)`}
          fillOpacity="0.94"
          stroke="var(--es-stroke-strong)"
          strokeWidth="1.5"
        />
        <circle cx="108" cy="73" r="18.5" fill="var(--es-accent)" fillOpacity="0.07" />
        <path
          d="M96.5 65C99.5 60.5 104 58.5 109 58.5"
          fill="none"
          stroke="var(--es-accent)"
          strokeOpacity="0.62"
          strokeWidth="1.6"
          strokeLinecap="round"
        />
        <line
          x1="98"
          y1="75"
          x2="118"
          y2="75"
          stroke="var(--secondary)"
          strokeOpacity="0.42"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeDasharray="3 4"
        />
      </g>
    </>
  );
}

function ConversationScene({ uid }: SceneProps) {
  return (
    <>
      <StudioBackdrop uid={uid} shadowY={130} shadowRx={58} />
      {/* User capsule on top right */}
      <g className="es-art-back">
        <rect
          x="86"
          y="34"
          width="72"
          height="30"
          rx="15"
          fill="var(--surface-user-message)"
          stroke="var(--es-stroke)"
          strokeWidth="1.15"
        />
        <rect x="100" y="44" width="42" height="3.6" rx="1.8" fill="var(--text)" opacity="0.45" />
        <rect x="112" y="51.5" width="30" height="3" rx="1.5" fill="var(--secondary)" opacity="0.34" />
      </g>
      {/* Assistant editorial card on lower left */}
      <g className="es-art-float">
        <rect
          x="42"
          y="65"
          width="98"
          height="48"
          rx="18"
          fill={`url(#${uid}-card)`}
          stroke="var(--es-stroke)"
          strokeWidth="1.2"
        />
        <rect x="43" y="66" width="96" height="46" rx="17" fill="none" stroke="var(--es-rim)" strokeWidth="1" />
        <circle cx="59" cy="81" r="5.5" fill="var(--es-accent)" fillOpacity="0.14" />
        <circle cx="59" cy="81" r="2.4" fill="var(--es-accent)" />
        <rect x="72" y="77" width="48" height="3.8" rx="1.9" fill="var(--text)" opacity="0.64" />
        <rect x="72" y="86" width="54" height="3.2" rx="1.6" fill="var(--secondary)" opacity="0.36" />
        <rect x="72" y="94" width="34" height="3.2" rx="1.6" fill="var(--secondary)" opacity="0.24" />
      </g>
    </>
  );
}

function CompanionMattersScene({ uid }: SceneProps) {
  return (
    <>
      <StudioBackdrop uid={uid} shadowY={130} shadowRx={56} />
      <g className="es-art-back">
        <path
          d="M66 50C66 72 86 72 100 78C114 84 132 88 132 104"
          fill="none"
          stroke="var(--es-accent)"
          strokeOpacity="0.4"
          strokeWidth="1.45"
          strokeLinecap="round"
          strokeDasharray="3 3.5"
        />
      </g>
      <g className="es-art-main">
        <rect
          x="46"
          y="33"
          width="86"
          height="31"
          rx="14"
          fill={`url(#${uid}-card)`}
          stroke="var(--es-stroke)"
          strokeWidth="1.2"
        />
        <rect x="47" y="34" width="84" height="29" rx="13" fill="none" stroke="var(--es-rim)" strokeWidth="0.9" />
        <circle cx="63" cy="48.5" r="5.5" fill="var(--es-accent)" fillOpacity="0.14" />
        <circle cx="63" cy="48.5" r="2.4" fill="var(--es-accent)" />
        <rect x="75" y="44.5" width="42" height="3.6" rx="1.8" fill="var(--text)" opacity="0.62" />
        <rect x="75" y="51.5" width="28" height="3" rx="1.5" fill="var(--secondary)" opacity="0.35" />
      </g>
      <g className="es-art-float">
        <rect
          x="68"
          y="78"
          width="88"
          height="37"
          rx="16"
          fill={`url(#${uid}-card)`}
          stroke="var(--es-stroke)"
          strokeWidth="1.2"
        />
        <rect x="69" y="79" width="86" height="35" rx="15" fill="none" stroke="var(--es-rim)" strokeWidth="1" />
        <rect x="82" y="90" width="46" height="3.8" rx="1.9" fill="var(--text)" opacity="0.64" />
        <rect x="82" y="99" width="32" height="3.2" rx="1.6" fill="var(--secondary)" opacity="0.34" />
        <circle cx="141" cy="96.5" r="4.8" fill="var(--es-accent)" fillOpacity="0.14" />
        <circle cx="141" cy="96.5" r="2.1" fill="var(--es-accent)" />
      </g>
    </>
  );
}

function PlansScene({ uid }: SceneProps) {
  return (
    <>
      <StudioBackdrop uid={uid} shadowY={130} shadowRx={54} guide="orbit" />
      <g className="es-art-back">
        <ellipse
          cx="100"
          cy="74"
          rx="58"
          ry="25"
          transform="rotate(-14 100 74)"
          fill="none"
          stroke="var(--es-accent)"
          strokeOpacity="0.3"
          strokeWidth="1.2"
          strokeDasharray="3.5 4"
        />
      </g>
      {/* Precision horological dial */}
      <g className="es-art-main">
        <circle cx="100" cy="74" r="36" fill={`url(#${uid}-card)`} stroke="var(--es-stroke)" strokeWidth="1.2" />
        <circle cx="100" cy="74" r="34.5" fill="none" stroke="var(--es-rim)" strokeWidth="1" />
        <line
          x1="100"
          y1="45"
          x2="100"
          y2="50"
          stroke="var(--secondary)"
          strokeOpacity="0.52"
          strokeWidth="1.4"
          strokeLinecap="round"
        />
        <line
          x1="100"
          y1="98"
          x2="100"
          y2="103"
          stroke="var(--secondary)"
          strokeOpacity="0.32"
          strokeWidth="1.4"
          strokeLinecap="round"
        />
        <line
          x1="71"
          y1="74"
          x2="76"
          y2="74"
          stroke="var(--secondary)"
          strokeOpacity="0.32"
          strokeWidth="1.4"
          strokeLinecap="round"
        />
        <line
          x1="124"
          y1="74"
          x2="129"
          y2="74"
          stroke="var(--secondary)"
          strokeOpacity="0.52"
          strokeWidth="1.4"
          strokeLinecap="round"
        />
        <path d="M100 74V52A22 22 0 0 1 118 61Z" fill="var(--es-accent)" fillOpacity="0.12" />
        <path
          d="M100 55V74L113 81.5"
          fill="none"
          stroke="var(--text)"
          strokeOpacity="0.76"
          strokeWidth="1.9"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <circle cx="100" cy="74" r="3.2" fill="var(--es-accent)" />
      </g>
      <g className="es-art-float">
        <circle cx="151" cy="60" r="4.6" fill="var(--raised)" stroke="var(--es-accent)" strokeWidth="1.5" />
        <circle cx="49" cy="88" r="3.6" fill="var(--es-accent)" opacity="0.58" />
      </g>
    </>
  );
}

function SpecScene({ uid }: SceneProps) {
  return (
    <>
      <StudioBackdrop uid={uid} shadowY={130} shadowRx={56} />
      <g className="es-art-back" transform="rotate(-5 92 76)">
        <rect
          x="50"
          y="34"
          width="74"
          height="84"
          rx="14"
          fill={`url(#${uid}-back)`}
          stroke="var(--es-stroke)"
          strokeWidth="1.15"
        />
        <line x1="64" y1="48" x2="110" y2="48" stroke="var(--es-hairline)" strokeWidth="1" />
        <line x1="64" y1="62" x2="110" y2="62" stroke="var(--es-hairline)" strokeWidth="1" />
        <line x1="76" y1="42" x2="76" y2="102" stroke="var(--es-hairline)" strokeWidth="1" />
      </g>
      <g className="es-art-main">
        <rect
          x="68"
          y="28"
          width="80"
          height="90"
          rx="16"
          fill={`url(#${uid}-card)`}
          stroke="var(--es-stroke)"
          strokeWidth="1.2"
        />
        <rect x="69" y="29" width="78" height="88" rx="15" fill="none" stroke="var(--es-rim)" strokeWidth="1" />
        <rect x="82" y="43" width="38" height="4.6" rx="2.3" fill="var(--text)" opacity="0.7" />
        <rect x="82" y="55" width="52" height="3.2" rx="1.6" fill="var(--secondary)" opacity="0.34" />
        <rect x="82" y="63" width="44" height="3.2" rx="1.6" fill="var(--secondary)" opacity="0.24" />
        <circle
          cx="86"
          cy="79"
          r="3.8"
          fill="var(--es-accent)"
          fillOpacity="0.14"
          stroke="var(--es-accent)"
          strokeWidth="1.2"
        />
        <path
          d="M84.3 79L85.7 80.4L88.1 77.7"
          fill="none"
          stroke="var(--es-accent)"
          strokeWidth="1.25"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <rect x="95" y="77.2" width="36" height="3.4" rx="1.7" fill="var(--text)" opacity="0.54" />
        <circle cx="86" cy="93" r="3.8" fill="none" stroke="var(--es-stroke-strong)" strokeWidth="1.15" />
        <rect x="95" y="91.2" width="28" height="3.4" rx="1.7" fill="var(--secondary)" opacity="0.34" />
      </g>
      <g className="es-art-float">
        <rect
          x="126"
          y="87"
          width="34"
          height="19"
          rx="9.5"
          fill={`url(#${uid}-card)`}
          stroke="var(--es-accent)"
          strokeOpacity="0.5"
          strokeWidth="1.2"
        />
        <rect x="134" y="94.8" width="18" height="3.6" rx="1.8" fill="var(--es-accent)" opacity="0.75" />
      </g>
    </>
  );
}

function SpecFilesScene({ uid }: SceneProps) {
  return (
    <>
      <StudioBackdrop uid={uid} shadowY={130} shadowRx={54} />
      <g className="es-art-main">
        <rect
          x="50"
          y="30"
          width="100"
          height="88"
          rx="18"
          fill={`url(#${uid}-card)`}
          stroke="var(--es-stroke)"
          strokeWidth="1.2"
        />
        <rect x="51" y="31" width="98" height="86" rx="17" fill="none" stroke="var(--es-rim)" strokeWidth="1" />
        <path
          d="M68 58V93C68 97 70 99 74 99H80"
          fill="none"
          stroke="var(--es-accent)"
          strokeOpacity="0.45"
          strokeWidth="1.3"
          strokeLinecap="round"
        />
        <line x1="68" y1="78" x2="80" y2="78" stroke="var(--es-stroke)" strokeWidth="1.3" strokeLinecap="round" />
        <rect x="62" y="42" width="76" height="16" rx="8" fill="var(--es-accent)" fillOpacity="0.1" />
        <circle cx="71" cy="50" r="2.8" fill="var(--es-accent)" />
        <rect x="79" y="48.2" width="44" height="3.6" rx="1.8" fill="var(--text)" opacity="0.68" />
        <circle cx="84" cy="78" r="2.5" fill="var(--secondary)" opacity="0.55" />
        <rect x="92" y="76.2" width="42" height="3.4" rx="1.7" fill="var(--secondary)" opacity="0.46" />
        <circle cx="84" cy="99" r="2.5" fill="var(--es-accent)" opacity="0.72" />
        <rect x="92" y="97.2" width="34" height="3.4" rx="1.7" fill="var(--secondary)" opacity="0.36" />
      </g>
      <g className="es-art-float">
        <circle
          cx="144"
          cy="43"
          r="11"
          fill={`url(#${uid}-card)`}
          stroke="var(--es-accent)"
          strokeOpacity="0.52"
          strokeWidth="1.2"
        />
        <path
          d="M140.2 43.2L142.8 45.8L148 40.6"
          fill="none"
          stroke="var(--es-accent)"
          strokeWidth="1.55"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </g>
    </>
  );
}

function HistoryScene({ uid }: SceneProps) {
  return (
    <>
      <StudioBackdrop uid={uid} shadowY={130} shadowRx={56} />
      <g className="es-art-back">
        <line
          x1="56"
          y1="32"
          x2="56"
          y2="117"
          stroke="var(--es-stroke)"
          strokeWidth="1.3"
          strokeLinecap="round"
          strokeDasharray="3 3.5"
        />
        <circle cx="56" cy="46" r="4" fill="var(--es-accent)" />
        <circle cx="56" cy="76" r="3.4" fill="var(--raised)" stroke="var(--es-accent)" strokeWidth="1.4" />
        <circle cx="56" cy="103" r="2.8" fill="var(--raised)" stroke="var(--es-stroke-strong)" strokeWidth="1.25" />
      </g>
      <g className="es-art-main">
        <rect
          x="70"
          y="34"
          width="86"
          height="25"
          rx="12"
          fill={`url(#${uid}-card)`}
          stroke="var(--es-stroke)"
          strokeWidth="1.2"
        />
        <rect x="82" y="42" width="44" height="3.6" rx="1.8" fill="var(--text)" opacity="0.66" />
        <rect x="82" y="49" width="28" height="2.8" rx="1.4" fill="var(--secondary)" opacity="0.34" />

        <rect
          x="70"
          y="64.5"
          width="78"
          height="23"
          rx="11"
          fill={`url(#${uid}-card)`}
          stroke="var(--es-stroke)"
          strokeWidth="1.15"
          opacity="0.9"
        />
        <rect x="82" y="74" width="38" height="3.4" rx="1.7" fill="var(--secondary)" opacity="0.46" />

        <rect
          x="70"
          y="93"
          width="66"
          height="21"
          rx="10"
          fill={`url(#${uid}-back)`}
          stroke="var(--es-stroke)"
          strokeWidth="1.1"
          opacity="0.76"
        />
        <rect x="82" y="102" width="30" height="3" rx="1.5" fill="var(--secondary)" opacity="0.32" />
      </g>
    </>
  );
}

function LibraryScene({ uid }: SceneProps) {
  return (
    <>
      <StudioBackdrop uid={uid} shadowY={130} shadowRx={56} />
      <g className="es-art-back">
        <rect
          x="48"
          y="30"
          width="104"
          height="88"
          rx="22"
          fill={`url(#${uid}-back)`}
          stroke="var(--es-stroke)"
          strokeWidth="1.15"
        />
      </g>
      <g className="es-art-main">
        {/* Tile 1: sculpted Ramulus branch hallmark */}
        <rect
          x="58"
          y="40"
          width="39"
          height="31"
          rx="12"
          fill="var(--es-accent)"
          fillOpacity="0.11"
          stroke="var(--es-accent)"
          strokeOpacity="0.46"
          strokeWidth="1.15"
        />
        <g transform="translate(65.5 43.5) scale(0.24)">
          <path d={BRAND_MARK_BRANCH_PATH} fill="var(--es-accent)" />
        </g>

        {/* Tile 2: structured rules */}
        <rect
          x="103"
          y="40"
          width="39"
          height="31"
          rx="12"
          fill={`url(#${uid}-card)`}
          stroke="var(--es-stroke)"
          strokeWidth="1.15"
        />
        <rect x="112" y="50" width="21" height="3.4" rx="1.7" fill="var(--text)" opacity="0.54" />
        <rect x="112" y="57.5" width="15" height="2.8" rx="1.4" fill="var(--secondary)" opacity="0.34" />

        {/* Tile 3: connected MCP endpoints */}
        <rect
          x="58"
          y="77"
          width="39"
          height="31"
          rx="12"
          fill={`url(#${uid}-card)`}
          stroke="var(--es-stroke)"
          strokeWidth="1.15"
        />
        <circle cx="71" cy="92.5" r="3" fill="var(--secondary)" opacity="0.5" />
        <circle cx="84" cy="92.5" r="3" fill="var(--es-accent)" opacity="0.7" />
        <line x1="74" y1="92.5" x2="81" y2="92.5" stroke="var(--es-stroke-strong)" strokeWidth="1.25" />

        {/* Tile 4: expansion slot */}
        <rect
          x="103"
          y="77"
          width="39"
          height="31"
          rx="12"
          fill="none"
          stroke="var(--es-stroke-strong)"
          strokeOpacity="0.6"
          strokeWidth="1.15"
          strokeDasharray="3 3"
        />
        <path
          d="M122.5 87.5V97.5M117.5 92.5H127.5"
          stroke="var(--secondary)"
          strokeWidth="1.45"
          strokeLinecap="round"
          opacity="0.65"
        />
      </g>
    </>
  );
}

function TerminalScene({ uid }: SceneProps) {
  return (
    <>
      <StudioBackdrop uid={uid} shadowY={130} shadowRx={56} />
      <g className="es-art-main">
        <rect
          x="44"
          y="36"
          width="112"
          height="78"
          rx="18"
          fill={`url(#${uid}-card)`}
          stroke="var(--es-stroke)"
          strokeWidth="1.2"
        />
        <rect x="45" y="37" width="110" height="76" rx="17" fill="none" stroke="var(--es-rim)" strokeWidth="1" />
        <rect
          x="52"
          y="53"
          width="96"
          height="53"
          rx="11"
          fill="var(--inset)"
          stroke="var(--es-hairline)"
          strokeWidth="1"
        />
        <circle cx="58" cy="44.5" r="2.3" fill="var(--es-muted)" opacity="0.55" />
        <circle cx="66.5" cy="44.5" r="2.3" fill="var(--es-muted)" opacity="0.38" />
        <circle cx="75" cy="44.5" r="2.3" fill="var(--es-muted)" opacity="0.26" />
        <path
          d="M65 72.5L71.5 78.5L65 84.5"
          fill="none"
          stroke="var(--es-accent)"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <rect x="78.5" y="82.5" width="13" height="2.4" rx="1.2" fill="var(--text)" opacity="0.6" />
        <rect x="65" y="93" width="44" height="2.8" rx="1.4" fill="var(--secondary)" opacity="0.24" />
      </g>
    </>
  );
}

function OfflineScene({ uid }: SceneProps) {
  return (
    <>
      <StudioBackdrop uid={uid} shadowY={129} shadowRx={54} />
      <g className="es-art-back">
        <path
          d="M74 74H126"
          fill="none"
          stroke="var(--es-accent)"
          strokeOpacity="0.48"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeDasharray="3.5 4.5"
        />
      </g>
      <g className="es-art-main">
        <rect
          x="42"
          y="57"
          width="34"
          height="34"
          rx="12"
          fill={`url(#${uid}-card)`}
          stroke="var(--es-stroke)"
          strokeWidth="1.2"
        />
        <circle cx="59" cy="74" r="4.5" fill="var(--es-muted)" opacity="0.52" />

        <rect
          x="124"
          y="57"
          width="34"
          height="34"
          rx="12"
          fill={`url(#${uid}-card)`}
          stroke="var(--es-stroke)"
          strokeWidth="1.2"
        />
        <circle cx="141" cy="74" r="4.5" fill="var(--es-accent)" opacity="0.62" />
      </g>
      <g className="es-art-float">
        <circle
          cx="100"
          cy="74"
          r="12"
          fill={`url(#${uid}-card)`}
          stroke="var(--es-accent)"
          strokeOpacity="0.6"
          strokeWidth="1.35"
        />
        <line
          x1="97.2"
          y1="69.5"
          x2="97.2"
          y2="78.5"
          stroke="var(--es-accent)"
          strokeWidth="1.9"
          strokeLinecap="round"
        />
        <line
          x1="102.8"
          y1="69.5"
          x2="102.8"
          y2="78.5"
          stroke="var(--es-accent)"
          strokeWidth="1.9"
          strokeLinecap="round"
        />
      </g>
    </>
  );
}

function ErrorScene({ uid }: SceneProps) {
  return (
    <>
      <StudioBackdrop uid={uid} shadowY={129} shadowRx={54} />
      <g className="es-art-main">
        <path
          d="M62 34H114L138 58V103C138 109.6 132.6 115 126 115H74C67.4 115 62 109.6 62 103V46C62 39.4 67.4 34 74 34Z"
          fill={`url(#${uid}-card)`}
          stroke="var(--es-stroke)"
          strokeWidth="1.2"
          strokeLinejoin="round"
        />
        <path
          d="M114 34V50C114 54.4 117.6 58 122 58H138"
          fill="var(--inset)"
          stroke="var(--es-stroke)"
          strokeWidth="1.15"
          strokeLinejoin="round"
        />
        <rect x="76" y="73" width="46" height="3.4" rx="1.7" fill="var(--es-muted)" opacity="0.4" />
        <rect x="76" y="83" width="34" height="3" rx="1.5" fill="var(--es-muted)" opacity="0.28" />
        <rect x="76" y="93" width="40" height="3" rx="1.5" fill="var(--es-muted)" opacity="0.2" />
      </g>
      <g className="es-art-float">
        <circle
          cx="132"
          cy="93"
          r="14.5"
          fill={`url(#${uid}-card)`}
          stroke="var(--es-accent)"
          strokeOpacity="0.68"
          strokeWidth="1.45"
        />
        <line x1="132" y1="86.8" x2="132" y2="94.4" stroke="var(--es-accent)" strokeWidth="2" strokeLinecap="round" />
        <circle cx="132" cy="99.2" r="1.35" fill="var(--es-accent)" />
      </g>
    </>
  );
}

/** Studio companion empty stage: clean architectural concentric ring framing the Companion or CompanionEmptyEmblem. */
function CompanionCompanionArt({ uid }: SceneProps) {
  const primaryCompanion = useOptionalHostTree(
    (s) => resolveCompanionFromList(s.allCompanions ?? s.companions ?? [], null, s.primaryCompanionId),
    null,
  );
  const companionReady = Boolean(primaryCompanion && primaryCompanion.configured !== false);
  const companionAppearance = primaryCompanion?.appearance ?? DEFAULT_COMPANION_APPEARANCE;
  return (
    <div className="es-companion-stage" aria-hidden="true">
      <svg className="es-companion-halo" viewBox="0 0 200 150" fill="none" aria-hidden="true" focusable="false">
        <SceneDefs uid={uid} />
        <StudioBackdrop uid={uid} shadowY={126} shadowRx={44} guide="orbit" />
      </svg>
      {companionReady ? (
        <CompanionAvatar
          appearance={companionAppearance}
          state="idle"
          size={84}
          motion="hero"
          className="es-companion-img"
        />
      ) : (
        <CompanionEmptyEmblem size={74} glow className="es-companion-img" />
      )}
    </div>
  );
}

const SCENES: Record<Exclude<EmptyScene, "companion">, (p: SceneProps) => JSX.Element> = {
  stage: StageScene,
  "agent-tree": AgentTreeScene,
  "changes-clean": ChangesCleanScene,
  "changes-nogit": ChangesNoGitScene,
  files: FilesScene,
  search: SearchScene,
  conversation: ConversationScene,
  "companion-matters": CompanionMattersScene,
  plans: PlansScene,
  spec: SpecScene,
  "spec-files": SpecFilesScene,
  history: HistoryScene,
  library: LibraryScene,
  terminal: TerminalScene,
  offline: OfflineScene,
  error: ErrorScene,
};

export function EmptyArt({
  scene,
  tone = "brand",
  compact = false,
}: {
  scene: EmptyScene;
  tone?: EmptyTone;
  compact?: boolean;
}) {
  const uid = `es${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  if (scene === "companion") {
    return (
      <div className={`es-art${compact ? " is-compact" : ""}`} data-tone={tone} aria-hidden="true">
        <CompanionCompanionArt uid={uid} />
      </div>
    );
  }
  const Scene = SCENES[scene];
  return (
    <div className={`es-art${compact ? " is-compact" : ""}`} data-tone={tone} aria-hidden="true">
      <svg className="es-svg" viewBox="0 0 200 150" fill="none" aria-hidden="true" focusable="false">
        <SceneDefs uid={uid} />
        <Scene uid={uid} />
      </svg>
    </div>
  );
}
