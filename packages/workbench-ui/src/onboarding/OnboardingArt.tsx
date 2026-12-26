// Architectural theme-adaptive studio artwork and live interactive previews for Ramulus onboarding.
// Every visual reads Workbench CSS custom properties so it harmonizes across all 6 palettes
// in light & dark modes, native macOS vibrancy, and every responsive viewport.
import type { Agent, CompanionAppearance, ExecutorInfo } from "@ramulus/core";
import { type CSSProperties, useEffect, useId, useState } from "react";
import { agentLogo } from "../assets.ts";
import { CompanionAvatar, type CompanionPoseState } from "../companion/CompanionAvatar.tsx";
import { EXECUTOR_NAMES } from "../destinations/library/shared.tsx";
import { useT } from "../i18n.tsx";
import { BrandMark, ExecLogo, Icon, type IconName } from "../icons.tsx";
import type { PlatformKind } from "../platform.ts";
import type { DestDef } from "../shell/types.ts";
import { WorkbenchModeSwitch } from "../shell/WorkbenchModeSwitch.tsx";
import {
  countVisibleRailEntries,
  type DestId,
  type RailPrefs,
  resolveCodeFontStack,
  resolveProseFontStack,
  resolveUiFontStack,
  TEXT_SCALE_FACTOR,
  type TextScale,
  type TypographyPrefs,
  visibleRailDests,
  type WorkbenchView,
} from "../state/ui-store.ts";

export type OnboardingProfile = "desktop" | "tablet" | "phone" | "web-desktop";

/** Step 1 · Architectural glass Workbench diorama with sculpted BrandMark seal and grounded Executor dock. */
export function WelcomeHeroArt({
  executors,
  profile,
  compact = false,
  railVisible = false,
}: {
  appearance?: CompanionAppearance;
  showCompanion?: boolean;
  patted?: boolean;
  bubble?: string | null;
  onPat?: () => void;
  executors: ExecutorInfo[];
  profile?: OnboardingProfile;
  compact?: boolean;
  railVisible?: boolean;
}) {
  const t = useT();
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const featured = pickFeaturedExecutors(executors, 10);
  const effectiveProfile: OnboardingProfile = profile ?? (compact ? "phone" : "desktop");
  const isPhone = effectiveProfile === "phone";

  return (
    <div className={`ob-hero-canvas${isPhone ? " is-compact" : ""}`} data-profile={effectiveProfile}>
      <div className="ob-hero-stage-card">
        <svg className="ob-hero-svg" viewBox={isPhone ? "102 14 256 260" : "0 0 460 288"} aria-hidden="true">
          <defs>
            <radialGradient id={`${uid}-aura`} cx="50%" cy="46%" r="54%">
              <stop offset="0%" stopColor="var(--brand-accent)" stopOpacity="0.11" />
              <stop offset="62%" stopColor="var(--brand-accent)" stopOpacity="0.03" />
              <stop offset="100%" stopColor="var(--brand-accent)" stopOpacity="0" />
            </radialGradient>
            <linearGradient id={`${uid}-frame`} x1="0%" y1="0%" x2="0%" y2="100%">
              <stop offset="0%" stopColor="var(--raised)" stopOpacity="0.98" />
              <stop offset="100%" stopColor="var(--surface)" stopOpacity="0.94" />
            </linearGradient>
            <linearGradient id={`${uid}-side`} x1="0%" y1="0%" x2="100%" y2="100%">
              <stop offset="0%" stopColor="var(--sidebar)" stopOpacity="0.96" />
              <stop offset="100%" stopColor="var(--inset)" stopOpacity="0.94" />
            </linearGradient>
            <radialGradient id={`${uid}-shadow`} cx="50%" cy="50%" r="50%">
              <stop offset="0%" stopColor="var(--text)" stopOpacity="0.12" />
              <stop offset="100%" stopColor="var(--text)" stopOpacity="0" />
            </radialGradient>
          </defs>

          {/* Subtle architectural studio ambient field & hairline guides */}
          <ellipse
            className="ob-hero-aura"
            cx="230"
            cy="144"
            rx={isPhone ? 116 : 206}
            ry={isPhone ? 114 : 120}
            fill={`url(#${uid}-aura)`}
          />
          <rect
            x={isPhone ? 116 : 22}
            y="18"
            width={isPhone ? 228 : 416}
            height="252"
            rx="30"
            fill="none"
            stroke="var(--border)"
            strokeOpacity="0.52"
            strokeWidth="1"
          />
          <line
            x1={isPhone ? 106 : 12}
            y1="144"
            x2={isPhone ? 116 : 22}
            y2="144"
            stroke="var(--border)"
            strokeOpacity="0.65"
            strokeWidth="1"
          />
          <line
            x1={isPhone ? 344 : 438}
            y1="144"
            x2={isPhone ? 354 : 448}
            y2="144"
            stroke="var(--border)"
            strokeOpacity="0.65"
            strokeWidth="1"
          />
          <ellipse
            className="ob-hero-shadow"
            cx="230"
            cy="256"
            rx={isPhone ? 88 : 146}
            ry="10"
            fill={`url(#${uid}-shadow)`}
          />

          {/* Profile-accurate architectural miniature Workbench */}
          {effectiveProfile === "phone" ? (
            <g className="ob-float-card" data-frame="phone">
              <rect
                x="154"
                y="26"
                width="152"
                height="234"
                rx="30"
                fill={`url(#${uid}-frame)`}
                stroke="var(--border)"
                strokeWidth="1.25"
              />
              <rect x="208" y="36" width="44" height="4" rx="2" fill="var(--secondary)" opacity="0.22" />
              {/* Floating top scope pill */}
              <rect
                x="167"
                y="49"
                width="74"
                height="19"
                rx="9.5"
                fill={`url(#${uid}-side)`}
                stroke="var(--hairline)"
                strokeWidth="0.9"
              />
              <circle cx="177" cy="58.5" r="3.2" fill="var(--brand-accent)" />
              <rect x="185" y="56.7" width="44" height="3.6" rx="1.8" fill="var(--text)" opacity="0.62" />
              <circle cx="272" cy="58.5" r="8" fill="var(--inset)" />
              <circle cx="290" cy="58.5" r="8" fill="var(--inset)" />

              {/* Conversation preview */}
              <rect x="200" y="80" width="93" height="26" rx="13" fill="var(--surface-user-message)" />
              <rect x="212" y="89" width="60" height="3.6" rx="1.8" fill="var(--text)" opacity="0.52" />
              <rect x="228" y="96.5" width="44" height="3" rx="1.5" fill="var(--secondary)" opacity="0.34" />

              <rect
                x="167"
                y="116"
                width="126"
                height="40"
                rx="14"
                fill="var(--raised)"
                stroke="var(--hairline)"
                strokeWidth="1"
              />
              <circle cx="180" cy="129" r="4.8" fill="var(--brand-accent)" fillOpacity="0.14" />
              <circle cx="180" cy="129" r="2.1" fill="var(--brand-accent)" />
              <rect x="191" y="125.5" width="84" height="3.8" rx="1.9" fill="var(--text)" opacity="0.62" />
              <rect x="191" y="135" width="64" height="3.2" rx="1.6" fill="var(--secondary)" opacity="0.34" />

              <rect
                x="167"
                y="165"
                width="98"
                height="20"
                rx="10"
                fill="var(--diff-added)"
                stroke="var(--status-accepted)"
                strokeOpacity="0.3"
                strokeWidth="1"
              />
              <path
                d="M177 175L180.5 178.2L186.5 172"
                fill="none"
                stroke="var(--status-accepted)"
                strokeWidth="1.55"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
              <rect x="193" y="173.2" width="54" height="3.6" rx="1.8" fill="var(--status-accepted)" opacity="0.7" />

              {/* Capsule composer */}
              <rect
                x="167"
                y="194"
                width="126"
                height="23"
                rx="11.5"
                fill="var(--raised)"
                stroke="var(--border)"
                strokeWidth="1"
              />
              <rect x="178" y="203.8" width="62" height="3.2" rx="1.6" fill="var(--secondary)" opacity="0.32" />
              <circle cx="281.5" cy="205.5" r="6.5" fill="var(--button)" />

              {/* Floating bottom nav capsule */}
              <rect
                x="167"
                y="226"
                width="126"
                height="24"
                rx="12"
                fill="var(--raised)"
                stroke="var(--border)"
                strokeWidth="1"
              />
              <rect x="172" y="230" width="28" height="16" rx="8" fill="var(--selection)" />
              <circle cx="186" cy="238" r="2.8" fill="var(--brand-accent)" />
              <circle cx="215" cy="238" r="2.8" fill="var(--secondary)" opacity="0.34" />
              <circle cx="244" cy="238" r="2.8" fill="var(--secondary)" opacity="0.34" />
              <circle cx="273" cy="238" r="2.8" fill="var(--secondary)" opacity="0.34" />
            </g>
          ) : effectiveProfile === "tablet" ? (
            <g className="ob-float-card" data-frame="tablet">
              <rect
                x="62"
                y="42"
                width="336"
                height="202"
                rx="24"
                fill={`url(#${uid}-frame)`}
                stroke="var(--border)"
                strokeWidth="1.25"
              />
              {railVisible ? (
                <>
                  <path
                    d="M86 43H98V243H86C73.3 243 63 232.7 63 220V66C63 53.3 73.3 43 86 43Z"
                    fill={`url(#${uid}-side)`}
                  />
                  <line x1="98" y1="43" x2="98" y2="243" stroke="var(--hairline)" strokeWidth="1" />
                  <circle cx="80.5" cy="64" r="5" fill="var(--brand-accent)" opacity="0.82" />
                  <rect x="73.5" y="84" width="14" height="14" rx="5" fill="var(--selection)" />
                  <rect x="73.5" y="106" width="14" height="14" rx="5" fill="var(--secondary)" opacity="0.2" />
                  <rect x="73.5" y="128" width="14" height="14" rx="5" fill="var(--secondary)" opacity="0.14" />
                  <circle cx="80.5" cy="224" r="5.5" fill="var(--secondary)" opacity="0.24" />
                </>
              ) : null}

              {/* Adaptive sheet sidebar */}
              <rect
                x={railVisible ? 105 : 74}
                y="52"
                width={railVisible ? 76 : 86}
                height="182"
                rx="15"
                fill={`url(#${uid}-side)`}
                stroke="var(--hairline)"
                strokeWidth="1"
              />
              <rect
                x={railVisible ? 114 : 84}
                y="65"
                width={railVisible ? 58 : 66}
                height="15"
                rx="7.5"
                fill="var(--selection)"
              />
              <rect
                x={railVisible ? 120 : 90}
                y="70.7"
                width="34"
                height="3.6"
                rx="1.8"
                fill="var(--brand-accent)"
                opacity="0.82"
              />
              <rect
                x={railVisible ? 116 : 86}
                y="92"
                width="44"
                height="3.6"
                rx="1.8"
                fill="var(--secondary)"
                opacity="0.34"
              />
              <rect
                x={railVisible ? 116 : 86}
                y="106"
                width="36"
                height="3.6"
                rx="1.8"
                fill="var(--secondary)"
                opacity="0.24"
              />
              <rect
                x={railVisible ? 116 : 86}
                y="120"
                width="48"
                height="3.6"
                rx="1.8"
                fill="var(--secondary)"
                opacity="0.2"
              />

              {/* Primary opaque reading stage */}
              <rect
                x={railVisible ? 189 : 168}
                y="52"
                width={railVisible ? 199 : 220}
                height="182"
                rx="16"
                fill="var(--surface)"
                stroke="var(--border)"
                strokeWidth="1"
              />
              <rect x="272" y="68" width="102" height="28" rx="14" fill="var(--surface-user-message)" />
              <rect x="284" y="77" width="68" height="4" rx="2" fill="var(--text)" opacity="0.52" />
              <rect x="302" y="85.5" width="50" height="3.2" rx="1.6" fill="var(--secondary)" opacity="0.34" />

              <circle cx={railVisible ? 208 : 188} cy="120" r="6" fill="var(--brand-accent)" fillOpacity="0.14" />
              <circle cx={railVisible ? 208 : 188} cy="120" r="2.6" fill="var(--brand-accent)" />
              <rect
                x={railVisible ? 222 : 202}
                y="115"
                width="114"
                height="4.2"
                rx="2.1"
                fill="var(--text)"
                opacity="0.62"
              />
              <rect
                x={railVisible ? 222 : 202}
                y="124.5"
                width="88"
                height="3.6"
                rx="1.8"
                fill="var(--secondary)"
                opacity="0.34"
              />

              <rect
                x={railVisible ? 202 : 182}
                y="144"
                width="112"
                height="22"
                rx="11"
                fill="var(--diff-added)"
                stroke="var(--status-accepted)"
                strokeOpacity="0.3"
                strokeWidth="1"
              />
              <path
                d={`M${railVisible ? 213 : 193} 155L${railVisible ? 216.5 : 196.5} 158.4L${railVisible ? 223 : 203} 152`}
                fill="none"
                stroke="var(--status-accepted)"
                strokeWidth="1.6"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
              <rect
                x={railVisible ? 230 : 210}
                y="153"
                width="64"
                height="4"
                rx="2"
                fill="var(--status-accepted)"
                opacity="0.68"
              />

              <rect
                x={railVisible ? 202 : 182}
                y="196"
                width={railVisible ? 172 : 192}
                height="26"
                rx="13"
                fill="var(--raised)"
                stroke="var(--border)"
                strokeWidth="1"
              />
              <rect
                x={railVisible ? 215 : 195}
                y="207.2"
                width="76"
                height="3.6"
                rx="1.8"
                fill="var(--secondary)"
                opacity="0.32"
              />
              <circle cx="361" cy="209" r="7.5" fill="var(--button)" />
            </g>
          ) : (
            <g className="ob-float-card" data-frame={effectiveProfile}>
              {/* Outer translucent Desktop / Web window shell */}
              <rect
                x="44"
                y="42"
                width="372"
                height="202"
                rx="22"
                fill={`url(#${uid}-frame)`}
                stroke="var(--border)"
                strokeWidth="1.25"
              />
              {/* Optional left rail */}
              {railVisible ? (
                <>
                  <path d="M66 43H76V243H66C54.4 243 45 233.6 45 222V64C45 52.4 54.4 43 66 43Z" fill="var(--rail)" />
                  <line x1="76" y1="43" x2="76" y2="243" stroke="var(--hairline)" strokeWidth="1" />
                  <rect x="54.5" y="80" width="12" height="12" rx="4" fill="var(--brand-accent)" opacity="0.86" />
                  <rect x="54.5" y="100" width="12" height="12" rx="4" fill="var(--secondary)" opacity="0.22" />
                  <rect x="54.5" y="120" width="12" height="12" rx="4" fill="var(--secondary)" opacity="0.16" />
                  <circle cx="60.5" cy="226" r="5" fill="var(--secondary)" opacity="0.24" />
                </>
              ) : null}

              {/* Recessed sidebar */}
              {railVisible ? (
                <rect x="76" y="43" width="78" height="200" fill={`url(#${uid}-side)`} />
              ) : (
                <path
                  d="M66 43H144V243H66C54.4 243 45 233.6 45 222V64C45 52.4 54.4 43 66 43Z"
                  fill={`url(#${uid}-side)`}
                />
              )}
              <line
                x1={railVisible ? 154 : 144}
                y1="43"
                x2={railVisible ? 154 : 144}
                y2="243"
                stroke="var(--hairline)"
                strokeWidth="1"
              />

              {/* Window controls */}
              {effectiveProfile === "desktop" ? (
                <>
                  <circle cx="58" cy="58" r="2.8" fill="var(--text)" opacity="0.28" />
                  <circle cx="67" cy="58" r="2.8" fill="var(--text)" opacity="0.18" />
                  <circle cx="76" cy="58" r="2.8" fill="var(--text)" opacity="0.14" />
                </>
              ) : (
                <circle cx="60" cy="58" r="4" fill="var(--brand-accent)" opacity="0.72" />
              )}

              {/* Mode switch pill & workspace rows */}
              <rect
                x={railVisible ? 84 : 56}
                y="73"
                width={railVisible ? 62 : 76}
                height="15"
                rx="7.5"
                fill="var(--raised)"
                stroke="var(--hairline)"
                strokeWidth="0.9"
              />
              <rect
                x={railVisible ? 86 : 58}
                y="75"
                width={railVisible ? 30 : 36}
                height="11"
                rx="5.5"
                fill="var(--selection)"
              />
              <rect
                x={railVisible ? 84 : 56}
                y="98"
                width={railVisible ? 62 : 76}
                height="15"
                rx="7.5"
                fill="var(--selection)"
              />
              <rect
                x={railVisible ? 91 : 63}
                y="103.5"
                width="38"
                height="4"
                rx="2"
                fill="var(--brand-accent)"
                opacity="0.82"
              />
              <rect
                x={railVisible ? 91 : 63}
                y="124"
                width="44"
                height="3.6"
                rx="1.8"
                fill="var(--secondary)"
                opacity="0.32"
              />
              <rect
                x={railVisible ? 91 : 63}
                y="138"
                width="34"
                height="3.6"
                rx="1.8"
                fill="var(--secondary)"
                opacity="0.24"
              />
              <rect
                x={railVisible ? 91 : 63}
                y="152"
                width="48"
                height="3.6"
                rx="1.8"
                fill="var(--secondary)"
                opacity="0.2"
              />

              {/* Primary conversation reading stage */}
              <rect
                x={railVisible ? 161 : 152}
                y="51"
                width={railVisible ? 158 : 167}
                height="184"
                rx="15"
                fill="var(--surface)"
                stroke="var(--hairline)"
                strokeWidth="1"
              />
              {/* Top tab bar */}
              <rect x={railVisible ? 170 : 161} y="59" width="54" height="12" rx="6" fill="var(--inset)" />
              <circle cx={railVisible ? 178 : 169} cy="65" r="2.2" fill="var(--brand-accent)" />
              <rect
                x={railVisible ? 184 : 175}
                y="63.5"
                width="30"
                height="3"
                rx="1.5"
                fill="var(--text)"
                opacity="0.52"
              />

              {/* User message capsule */}
              <rect x="218" y="82" width="90" height="26" rx="13" fill="var(--surface-user-message)" />
              <rect x="230" y="90.5" width="58" height="3.8" rx="1.9" fill="var(--text)" opacity="0.54" />
              <rect x="246" y="98.5" width="42" height="3" rx="1.5" fill="var(--secondary)" opacity="0.34" />

              {/* Assistant prose + verified diff chip */}
              <circle cx={railVisible ? 176 : 168} cy="126" r="5.5" fill="var(--brand-accent)" fillOpacity="0.14" />
              <circle cx={railVisible ? 176 : 168} cy="126" r="2.4" fill="var(--brand-accent)" />
              <rect
                x={railVisible ? 188 : 180}
                y="121"
                width="102"
                height="4"
                rx="2"
                fill="var(--text)"
                opacity="0.62"
              />
              <rect
                x={railVisible ? 188 : 180}
                y="130"
                width="78"
                height="3.4"
                rx="1.7"
                fill="var(--secondary)"
                opacity="0.34"
              />

              <rect
                x={railVisible ? 171 : 163}
                y="148"
                width="102"
                height="21"
                rx="10.5"
                fill="var(--diff-added)"
                stroke="var(--status-accepted)"
                strokeOpacity="0.3"
                strokeWidth="1"
              />
              <path
                d={`M${railVisible ? 182 : 174} 158.5L${railVisible ? 185.5 : 177.5} 161.8L${railVisible ? 191.5 : 183.5} 155.5`}
                fill="none"
                stroke="var(--status-accepted)"
                strokeWidth="1.6"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
              <rect
                x={railVisible ? 198 : 190}
                y="156.6"
                width="56"
                height="3.8"
                rx="1.9"
                fill="var(--status-accepted)"
                opacity="0.68"
              />

              {/* Composer dock */}
              <rect
                x={railVisible ? 171 : 163}
                y="198"
                width={railVisible ? 138 : 146}
                height="26"
                rx="13"
                fill="var(--raised)"
                stroke="var(--border)"
                strokeWidth="1"
              />
              <rect
                x={railVisible ? 183 : 175}
                y="209.3"
                width="60"
                height="3.4"
                rx="1.7"
                fill="var(--secondary)"
                opacity="0.32"
              />
              <circle cx="297" cy="211" r="7.5" fill="var(--button)" />

              {/* Secondary split diff/inspector pane */}
              <rect
                x="325"
                y="51"
                width="82"
                height="184"
                rx="15"
                fill="var(--surface)"
                stroke="var(--hairline)"
                strokeWidth="1"
              />
              <rect x="335" y="63" width="44" height="5" rx="2.5" fill="var(--text)" opacity="0.44" />
              <rect x="335" y="79" width="60" height="3.4" rx="1.7" fill="var(--secondary)" opacity="0.32" />
              <rect x="335" y="90" width="48" height="3.4" rx="1.7" fill="var(--secondary)" opacity="0.24" />
              <rect x="335" y="104" width="62" height="14" rx="6" fill="var(--diff-added)" />
              <rect x="341" y="109.2" width="40" height="3.4" rx="1.7" fill="var(--status-accepted)" opacity="0.64" />
              <rect x="335" y="128" width="54" height="3.4" rx="1.7" fill="var(--secondary)" opacity="0.26" />
              <rect x="335" y="139" width="42" height="3.4" rx="1.7" fill="var(--secondary)" opacity="0.2" />
              <rect x="335" y="150" width="50" height="3.4" rx="1.7" fill="var(--secondary)" opacity="0.16" />
            </g>
          )}
        </svg>

        {/* Sculpted architectural brand seal anchored at corner */}
        <span className="ob-hero-brand-seal" aria-hidden="true">
          <BrandMark size={isPhone ? 32 : 38} />
        </span>
      </div>

      {/* Borderless floating Agent showcase */}
      <div className="ob-hero-dock">
        <ul className="ob-hero-dock-list" aria-label={t("ob.welcome.aiTitle")}>
          {featured.map((item, index) => (
            <li
              key={item.id}
              className="ob-hero-dock-item"
              style={{ "--ob-dock-i": index } as CSSProperties}
              data-tip={item.name}
              aria-label={item.name}
            >
              <ExecLogo executor={item.id} />
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

const PREVIEW_RAIL_DOT_IDS = ["rail-dot-1", "rail-dot-2", "rail-dot-3", "rail-dot-4", "rail-dot-5"] as const;

/** Step 2 · Live Workbench atmosphere preview over an architectural ambient backdrop so 0–100% translucency is tangibly felt. */
export function AtmospherePreview({
  zoom,
  trafficLights,
  profile,
  mobilePreview = false,
  rail,
}: {
  zoom: number;
  trafficLights: boolean;
  profile?: OnboardingProfile;
  mobilePreview?: boolean;
  rail?: RailPrefs;
}) {
  const t = useT();
  const effectiveProfile: OnboardingProfile = profile ?? (mobilePreview ? "phone" : "desktop");
  const railOn = rail?.visible ?? false;
  const visibleDotCount = rail ? Math.min(5, Math.max(1, visibleRailDests(rail).length)) : 4;
  const visibleDots = PREVIEW_RAIL_DOT_IDS.slice(0, visibleDotCount);
  const style = {
    "--ob-pz": Math.max(0.86, Math.min(1.22, zoom)),
  } as CSSProperties;

  if (effectiveProfile === "phone") {
    return (
      <div className="ob-pv-wrap">
        <div className="ob-pv-backdrop is-phone" style={style}>
          <div className="ob-pv-phone" data-preview="phone" aria-hidden="true">
            <div className="ob-pv-p-top">
              <span className="ob-pv-p-pill">
                <i />
                <span>ramulus</span>
              </span>
              <span className="ob-pv-p-dots">
                <i />
                <i />
              </span>
            </div>
            <div className="ob-pv-p-body">
              <div className="ob-pv-p-user">{t("ob.atmo.pvUser")}</div>
              <p className="ob-pv-p-asst">{t("ob.atmo.pvAgent")}</p>
              <div className="ob-pv-p-comp">
                <span>{t("ob.atmo.pvPlaceholder")}</span>
                <i />
              </div>
            </div>
            <div className="ob-pv-p-bnav">
              <span className="on" />
              <span />
              <span />
              <span />
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (effectiveProfile === "tablet") {
    return (
      <div className="ob-pv-wrap">
        <div className="ob-pv-backdrop" style={style}>
          <div className="ob-pv-tablet" data-preview="tablet" data-rail={railOn ? "on" : "off"} aria-hidden="true">
            <div className="ob-pv-rail">
              <span className="ob-pv-brand">
                <BrandMark size={13} />
              </span>
              {visibleDots.map((dotId) => (
                <span key={dotId} className={`ob-pv-ri${dotId === PREVIEW_RAIL_DOT_IDS[0] ? " on" : ""}`} />
              ))}
              <span className="ob-pv-ri foot" />
            </div>
            <div className="ob-pv-t-stage">
              <div className="ob-pv-t-top">
                <span className="ob-pv-t-chip" />
                <span className="ob-pv-t-crumb">ramulus</span>
                <span className="ob-pv-t-chip end" />
              </div>
              <div className="ob-pv-t-body">
                <div className="ob-pv-t-sheet">
                  <span className="ob-pv-row on">{t("ob.atmo.pvTask1")}</span>
                  <span className="ob-pv-row">{t("ob.atmo.pvTask2")}</span>
                </div>
                <div className="ob-pv-main ob-pv-t-main">
                  <div className="ob-pv-user">{t("ob.atmo.pvUser")}</div>
                  <p className="ob-pv-asst">{t("ob.atmo.pvAgent")}</p>
                  <div className="ob-pv-comp">
                    <span>{t("ob.atmo.pvPlaceholder")}</span>
                    <i />
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="ob-pv-wrap">
      <div className="ob-pv-backdrop" style={style}>
        <div
          className="ob-pv-frame"
          data-preview={effectiveProfile}
          data-rail={railOn ? "on" : "off"}
          aria-hidden="true"
        >
          <div className="ob-pv-rail">
            {trafficLights ? (
              <span className="ob-pv-lights">
                <i />
                <i />
                <i />
              </span>
            ) : (
              <span className="ob-pv-brand">
                <BrandMark size={13} />
              </span>
            )}
            {visibleDots.map((dotId) => (
              <span key={dotId} className={`ob-pv-ri${dotId === PREVIEW_RAIL_DOT_IDS[0] ? " on" : ""}`} />
            ))}
            <span className="ob-pv-ri foot" />
          </div>
          <div className="ob-pv-side">
            <span className="ob-pv-side-head">
              {!railOn && trafficLights ? (
                <span className="ob-pv-lights">
                  <i />
                  <i />
                  <i />
                </span>
              ) : null}
              <b>Ramulus</b>
            </span>
            <span className="ob-pv-row on">{t("ob.atmo.pvTask1")}</span>
            <span className="ob-pv-row">{t("ob.atmo.pvTask2")}</span>
            <span className="ob-pv-row">{t("ob.atmo.pvTask3")}</span>
          </div>
          <div className="ob-pv-panes">
            <div className="ob-pv-main">
              <div className="ob-pv-user">{t("ob.atmo.pvUser")}</div>
              <p className="ob-pv-asst">{t("ob.atmo.pvAgent")}</p>
              <div className="ob-pv-comp">
                <span>{t("ob.atmo.pvPlaceholder")}</span>
                <i />
              </div>
            </div>
            <div className="ob-pv-pane2">
              <span className="ob-pv-p2-tab" />
              <span className="ob-pv-p2-line w80" />
              <span className="ob-pv-p2-line w60" />
              <span className="ob-pv-p2-diff" />
              <span className="ob-pv-p2-line w70" />
              <span className="ob-pv-p2-line w50" />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

/** Interactive navigation preview with the destination menu and sidebar mode switch. */
export function RailLayoutPreview({
  view,
  profile,
  rail,
  dests,
  companionAppearance,
  companionReady,
  companionEnabled,
  companionName,
  glass,
  trafficLights,
}: {
  profile: OnboardingProfile;
  view: WorkbenchView;
  rail: RailPrefs;
  dests: Readonly<Record<DestId, DestDef>>;
  companionAppearance: CompanionAppearance;
  companionReady: boolean;
  companionEnabled: boolean;
  companionName: string;
  glass: number;
  trafficLights: boolean;
}) {
  const t = useT();
  const [activeDest, setActiveDest] = useState<DestId>("workbench");
  const [menuOpen, setMenuOpen] = useState(false);

  const visibleDests = visibleRailDests(rail);
  const entryCount = countVisibleRailEntries(rail);
  const isTablet = profile === "tablet";

  useEffect(() => {
    if (rail.visible) {
      setMenuOpen(false);
      if (activeDest === "companion" && !rail.showCompanion) {
        setActiveDest("workbench");
      } else if (activeDest !== "companion" && activeDest !== "workbench" && rail.hidden.includes(activeDest)) {
        setActiveDest("workbench");
      }
    }
  }, [activeDest, rail.hidden, rail.showCompanion, rail.visible]);

  const activeTitle =
    activeDest === "workbench" ? "Ramulus" : activeDest === "companion" ? companionName : t(dests[activeDest].label);
  const activeStageLabel = activeDest === "companion" ? companionName : t(dests[activeDest].label);
  const activeStageIcon: IconName = activeDest === "companion" ? "companion" : dests[activeDest].icon;
  const showModeSwitch = !rail.visible;

  return (
    <div className="ob-rpv-wrap">
      <div
        className="ob-pv-backdrop is-rail-pv"
        data-glass={glass > 0 ? "on" : "off"}
        style={{ "--ob-glass-pct": `${glass}%` } as CSSProperties}
      >
        <div
          className={`ob-rpv-frame${isTablet ? " is-tablet" : ""}`}
          data-rail={rail.visible ? "on" : "off"}
          data-preview={profile}
          data-glass={glass > 0 ? "on" : "off"}
        >
          {/* Left live miniature destination rail */}
          <div
            className="ob-rpv-rail"
            aria-hidden={!rail.visible || undefined}
            inert={!rail.visible ? true : undefined}
          >
            {rail.showCompanion ? (
              <button
                type="button"
                className="ob-rpv-ri is-companion"
                data-pv-dest="companion"
                aria-pressed={activeDest === "companion"}
                aria-label={companionName}
                data-tip={companionName}
                onClick={() => setActiveDest("companion")}
              >
                {companionReady ? (
                  <CompanionAvatar
                    appearance={companionAppearance}
                    state={companionEnabled ? "idle" : "sleeping"}
                    size={20}
                  />
                ) : (
                  <Icon name="companion" cls="xs" />
                )}
              </button>
            ) : null}

            <div className="ob-rpv-flow">
              {visibleDests.map((id) => {
                const d = dests[id];
                const label = t(d.label);
                return (
                  <button
                    key={id}
                    type="button"
                    className="ob-rpv-ri"
                    data-pv-dest={id}
                    aria-pressed={activeDest === id}
                    aria-label={label}
                    data-tip={label}
                    onClick={() => setActiveDest(id)}
                  >
                    <Icon name={d.icon} cls="xs" />
                  </button>
                );
              })}
            </div>

            <div className="ob-rpv-foot">
              {rail.showGuide ? (
                <span className="ob-rpv-guide" aria-hidden="true">
                  <Icon name="sparkles" cls="xs" />
                </span>
              ) : null}
              <span className="ob-rpv-av" aria-hidden="true">
                <i />
              </span>
            </div>
          </div>

          {/* Right live expanding workspace */}
          <div className="ob-rpv-work">
            <div className="ob-rpv-top">
              {trafficLights ? (
                <span className="ob-rpv-lights" aria-hidden="true">
                  <i />
                  <i />
                  <i />
                </span>
              ) : null}

              {!rail.visible ? (
                <div className="ob-rpv-sw-anchor">
                  <button
                    type="button"
                    className={`ob-rpv-switcher${menuOpen ? " is-open" : ""}`}
                    data-act="pv-dest-switcher"
                    aria-expanded={menuOpen}
                    onClick={() => setMenuOpen((v) => !v)}
                  >
                    <BrandMark size={12} />
                    <span className="ell">{activeTitle}</span>
                    <Icon name="down" cls="xs" />
                  </button>
                  {menuOpen ? (
                    <div className="ob-rpv-pop" role="menu" aria-label={t("ob.layout.pvDestinations")}>
                      <button
                        type="button"
                        className={`ob-rpv-pop-row${activeDest === "companion" ? " is-active" : ""}`}
                        role="menuitem"
                        onClick={() => {
                          setActiveDest("companion");
                          setMenuOpen(false);
                        }}
                      >
                        <Icon name="companion" cls="xs" />
                        <span className="ell">{companionName}</span>
                      </button>
                      {rail.order.map((id) => (
                        <button
                          key={id}
                          type="button"
                          className={`ob-rpv-pop-row${activeDest === id ? " is-active" : ""}`}
                          role="menuitem"
                          onClick={() => {
                            setActiveDest(id);
                            setMenuOpen(false);
                          }}
                        >
                          <Icon name={dests[id].icon} cls="xs" />
                          <span className="ell">{t(dests[id].label)}</span>
                        </button>
                      ))}
                    </div>
                  ) : null}
                </div>
              ) : (
                <span className="ob-rpv-brand">
                  <BrandMark size={12} />
                  <b>Ramulus</b>
                </span>
              )}

              <span className="ob-rpv-crumb ell" aria-hidden="true">
                {activeDest !== "workbench" ? (
                  <>
                    <Icon name={activeStageIcon} cls="xs" />
                    <span>{activeStageLabel}</span>
                  </>
                ) : (
                  <span>ramulus</span>
                )}
              </span>

              <span className="ob-rpv-top-end">
                <span className="ob-rpv-chip" aria-hidden="true" />
                {!rail.visible && isTablet ? (
                  <span className="ob-rpv-top-av" aria-hidden="true" title={t("avatar.label")}>
                    <i />
                  </span>
                ) : null}
              </span>
            </div>

            <div className="ob-rpv-body">
              <div className={isTablet ? "ob-rpv-t-sheet" : "ob-rpv-side"} aria-hidden={!showModeSwitch || undefined}>
                <div className="ob-view-example" data-view={view}>
                  <b>
                    <Icon name="folder" cls="xs" />
                    Ramulus
                  </b>
                  <span className="ob-example-branch">
                    <Icon name="branch" cls="xs" />
                    fix/ci
                  </span>
                  <span className="ob-pv-row on">{t("ob.atmo.pvTask1")}</span>
                  <span className="ob-example-branch">
                    <Icon name="branch" cls="xs" />
                    main
                  </span>
                  <span className="ob-pv-row">{t("ob.atmo.pvTask2")}</span>
                </div>
                {showModeSwitch ? (
                  <div className="ob-rpv-dock">
                    {!isTablet ? (
                      <span className="ob-rpv-dock-av" aria-hidden="true" title={t("avatar.label")}>
                        <i />
                      </span>
                    ) : null}
                    <WorkbenchModeSwitch
                      mode={activeDest === "workbench" || activeDest === "companion" ? activeDest : null}
                      companionMark={
                        companionReady ? (
                          <CompanionAvatar
                            appearance={companionAppearance}
                            state={companionEnabled ? "idle" : "sleeping"}
                            size={15}
                          />
                        ) : (
                          <Icon name="companion" cls="xs" />
                        )
                      }
                      onSelect={(next) => {
                        setMenuOpen(false);
                        setActiveDest(next);
                      }}
                    />
                  </div>
                ) : null}
              </div>

              <div className="ob-rpv-panes" aria-hidden="true">
                <div className="ob-pv-main ob-rpv-main">
                  <div className="ob-rpv-stage-bar">
                    <span className="ob-rpv-stage-tab">
                      <Icon name={activeStageIcon} cls="xs" />
                      <span className="ell">
                        {activeDest === "workbench" ? t("ob.atmo.pvTask1") : activeStageLabel}
                      </span>
                    </span>
                    {!rail.visible ? <span className="ob-rpv-wide-badge">+54px</span> : null}
                  </div>
                  <div className="ob-pv-user">{t("ob.atmo.pvUser")}</div>
                  <p className="ob-pv-asst">{t("ob.atmo.pvAgent")}</p>
                  <div className="ob-pv-comp">
                    <span>{t("wb.view.exampleDraft")}</span>
                    <i />
                  </div>
                </div>
                {!isTablet ? (
                  <div className="ob-pv-pane2 ob-rpv-pane2">
                    <span className="ob-pv-p2-tab" />
                    <span className="ob-pv-p2-line w80" />
                    <span className="ob-pv-p2-line w60" />
                    <span className="ob-pv-p2-diff" />
                    <span className="ob-pv-p2-line w70" />
                    <span className="ob-pv-p2-line w50" />
                  </div>
                ) : null}
              </div>
            </div>
          </div>
        </div>
      </div>

      <div className="ob-rpv-status" role="status" aria-live="polite">
        <span className="ob-rpv-status-dot" aria-hidden="true" />
        <span>{rail.visible ? t("ob.layout.pvRailOn", { n: entryCount }) : t("ob.layout.pvRailOff")}</span>
      </div>
    </div>
  );
}

/** Compact horizontal Companion Studio Card paired harmoniously under the Atmosphere preview. */
export function CompanionSanctuaryArt({
  appearance,
  enabled,
  patted,
  bubble,
  onPat,
  compact,
  companionName,
  speciesName,
}: {
  appearance: CompanionAppearance;
  enabled: boolean;
  patted: boolean;
  bubble: string | null;
  onPat: () => void;
  compact: boolean;
  companionName?: string;
  speciesName?: string;
}) {
  const t = useT();
  const pose: CompanionPoseState = !enabled ? "sleeping" : patted ? "wave" : "idle";
  const speech = bubble ?? (enabled ? t("ob.companion.bubbleActive") : t("ob.companion.bubbleSleep"));

  return (
    <div className={`ob-companion-studio-card${enabled ? "" : " is-off"}${compact ? " is-mobile" : ""}`}>
      <button type="button" className="ob-companion-stage-actor" aria-label={t("ob.welcome.patHint")} onClick={onPat}>
        <span className="ob-companion-ring" aria-hidden="true" />
        <CompanionAvatar
          appearance={appearance}
          state={pose}
          size={compact ? 58 : 82}
          glow={enabled}
          patted={patted}
          motion="hero"
        />
      </button>

      <div className="ob-companion-studio-copy">
        <div className="ob-companion-studio-meta">
          {companionName ? <b className="ell">{companionName}</b> : null}
          {speciesName ? <span className="tag">{speciesName}</span> : null}
        </div>
        <span className={`ob-companion-speech${bubble ? " is-live" : ""}`}>{speech}</span>
        <small className="ob-companion-cap">
          {t(compact ? "ob.companion.pvMobileCap" : "ob.companion.pvDesktopCap")}
        </small>
      </div>
    </div>
  );
}

// Paths and avatars share endpoints in the same 100 × 100 coordinate space.
const BRIDGE_LANES = {
  single: [50],
  pair: [20, 80],
  stack: [0, 50, 100],
};

type BridgeAgent = Pick<Agent, "id" | "executor" | "title">;

// Prefer different executor marks when available. Repeated marks still represent distinct Agents.
function previewAgents(agents: readonly BridgeAgent[]) {
  const limit = BRIDGE_LANES.stack.length;
  if (agents.length <= limit) return agents;
  const visible: BridgeAgent[] = [];
  for (const agent of agents) {
    if (!visible.some((item) => item.executor === agent.executor)) visible.push(agent);
    if (visible.length === limit) return visible;
  }
  for (const agent of agents) {
    if (!visible.includes(agent)) visible.push(agent);
    if (visible.length === limit) break;
  }
  return visible;
}

/** Touch Connect · Client → Host → Agent signal diagram. */
export function HostBridgeArt({
  platformKind,
  profile,
  compact,
  hostName,
  connected,
  pairing,
  agents,
}: {
  platformKind: PlatformKind;
  profile?: OnboardingProfile;
  compact: boolean;
  hostName: string;
  connected: boolean;
  pairing: boolean;
  agents: readonly BridgeAgent[];
}) {
  const deviceIcon: IconName =
    profile === "phone"
      ? "phone"
      : profile === "tablet"
        ? "tablet"
        : profile === "desktop"
          ? "monitor"
          : profile === "web-desktop"
            ? "globe"
            : platformKind === "mobile" || compact
              ? "phone"
              : platformKind === "desktop"
                ? "monitor"
                : "globe";
  const signal = pairing ? "pairing" : connected ? "connected" : "idle";
  const visible = connected ? previewAgents(agents) : [];
  const more = connected ? agents.length - visible.length : 0;
  const lanes =
    visible.length === 3 ? BRIDGE_LANES.stack : visible.length === 2 ? BRIDGE_LANES.pair : BRIDGE_LANES.single;
  return (
    <div className="ob-bridge-art" data-signal={signal}>
      <div className="ob-bridge-link" aria-hidden="true">
        <span key={signal} className="ob-signal-arc" />
      </div>
      <div className={`ob-bridge-branches${more ? " has-more" : ""}`} aria-hidden="true">
        <svg className="ob-bridge-svg" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
          {lanes.map((y) => (
            <path key={y} d={`M0 50H23C58 50 53 ${y} 91 ${y}H100`} vectorEffect="non-scaling-stroke" />
          ))}
        </svg>
        {lanes.map((y, index) => {
          const agent = visible[index];
          return (
            <span key={agent?.id ?? y} className="ob-bridge-agent" style={{ top: `${y}%` }} title={agent?.title}>
              {agent ? <ExecLogo executor={agent.executor} /> : <Icon name="agent" />}
            </span>
          );
        })}
        {more > 0 && <span className="ob-bridge-more num">+{more}</span>}
      </div>
      <div className="ob-bridge-node is-client">
        <Icon name={deviceIcon} />
      </div>
      <div className="ob-bridge-node is-host">
        <BrandMark />
        {signal === "connected" && (
          <span className="ob-bridge-check">
            <Icon name="check" cls="xs" />
          </span>
        )}
      </div>
      <span className="ob-bridge-cap ell" title={hostName}>
        {hostName}
      </span>
    </div>
  );
}

/** Step 3 · Live editorial Typography & Reading specimen driven by real Workbench typography tokens. */
export function TypographyPreviewArt({
  typography,
  textScale,
  presetLabel,
  compact = false,
}: {
  typography: TypographyPrefs;
  textScale: TextScale;
  presetLabel: string;
  compact?: boolean;
}) {
  const t = useT();
  const uiStack = resolveUiFontStack(typography);
  const proseStack = resolveProseFontStack(typography);
  const codeStack = resolveCodeFontStack(typography);
  const scale = TEXT_SCALE_FACTOR[textScale] ?? 1;
  const ligatureStyle: CSSProperties = typography.codeLigatures
    ? { fontVariantLigatures: "contextual common-ligatures" }
    : { fontVariantLigatures: "none", fontFeatureSettings: '"liga" 0, "calt" 0' };

  return (
    <div
      className={`ob-tpv-canvas${compact ? " is-compact" : ""}`}
      data-density-preview={typography.density}
      style={{ fontFamily: uiStack } as CSSProperties}
    >
      <div className="ob-tpv-card">
        <div className="ob-tpv-head">
          <span className="ob-tpv-title">
            <Icon name="type" cls="xs" />
            <span>{t("ob.typo.previewHeading")}</span>
          </span>
          <span className="ob-tpv-badges">
            <span className="ob-tpv-pill is-accent">{presetLabel}</span>
            <span className="ob-tpv-pill num">
              {typography.proseSize}px · {Math.round(scale * 100)}%
            </span>
          </span>
        </div>

        <div className="ob-tpv-body">
          <h3
            className="ob-tpv-h3"
            style={{
              fontFamily: proseStack,
              fontSize: `${Math.round(typography.proseSize * scale * 1.18 * 10) / 10}px`,
            }}
          >
            {t("set.typo.studioSampleHeading")}
          </h3>
          <p
            className="ob-tpv-prose"
            style={{
              fontFamily: proseStack,
              fontSize: `${Math.round(typography.proseSize * scale * 10) / 10}px`,
              lineHeight: typography.proseLineHeight,
            }}
          >
            {t("ob.typo.previewProse")}
          </p>
          <pre
            className="ob-tpv-code"
            style={{
              fontFamily: codeStack,
              fontSize: `${Math.round(typography.monoSize * scale * 10) / 10}px`,
              ...ligatureStyle,
            }}
          >
            <code>
              <span className="et-tok-kw">const</span> ready = size &gt;= <span className="et-tok-num">13</span>{" "}
              &amp;&amp; mode !== <span className="et-tok-str">&quot;blur&quot;</span>;{"\n"}
              <span className="typo-tok-cmt">{t("set.typo.studioSampleComment")}</span>
            </code>
          </pre>

          <div className="ob-tpv-rows" aria-hidden="true">
            <div className="ob-tpv-row is-active">
              <Icon name="folder" cls="xs" />
              <span className="ell">{t("ob.typo.previewRowA")}</span>
              <span className="ob-tpv-dot" />
            </div>
            <div className="ob-tpv-row">
              <Icon name="check" cls="xs" />
              <span className="ell">{t("ob.typo.previewRowB")}</span>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

/** Final Step · Poised architectural BrandMark completion seal (clean, editorial, zero clipart leaves/beans). */
export function ReadyBloomArt({
  appearance,
  showCompanion = false,
  patted,
  onPat,
}: {
  appearance?: CompanionAppearance;
  showCompanion?: boolean;
  patted?: boolean;
  onPat?: () => void;
}) {
  const t = useT();
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  return (
    <div className="ob-ready-art">
      <svg className="ob-ready-svg" viewBox="0 0 180 92" aria-hidden="true">
        <defs>
          <radialGradient id={`${uid}-bloom`} cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="var(--brand-accent)" stopOpacity="0.14" />
            <stop offset="68%" stopColor="var(--brand-accent)" stopOpacity="0.03" />
            <stop offset="100%" stopColor="var(--brand-accent)" stopOpacity="0" />
          </radialGradient>
        </defs>
        <ellipse className="ob-ready-aura" cx="90" cy="46" rx="84" ry="42" fill={`url(#${uid}-bloom)`} />
        <circle
          className="ob-ready-ring"
          cx="90"
          cy="46"
          r="38"
          fill="none"
          stroke="var(--border)"
          strokeOpacity="0.82"
          strokeWidth="1"
        />
        <circle
          className="ob-ready-ring is-inner"
          cx="90"
          cy="46"
          r="30"
          fill="none"
          stroke="var(--border)"
          strokeOpacity="0.45"
          strokeWidth="0.9"
        />
        <line x1="28" y1="46" x2="44" y2="46" stroke="var(--border)" strokeWidth="1" strokeLinecap="round" />
        <line x1="136" y1="46" x2="152" y2="46" stroke="var(--border)" strokeWidth="1" strokeLinecap="round" />
      </svg>
      <div className="ob-ready-seal">
        <BrandMark size={40} />
        {showCompanion && appearance && onPat ? (
          <button
            type="button"
            className="ob-ready-companion-badge"
            aria-label={t("ob.welcome.patHint")}
            onClick={onPat}
          >
            <CompanionAvatar
              appearance={appearance}
              state={patted ? "wave" : "idle"}
              size={28}
              patted={Boolean(patted)}
            />
          </button>
        ) : null}
      </div>
    </div>
  );
}

const HERO_SHOWCASE_DEFAULTS = [
  "claude",
  "codex",
  "opencode",
  "agy",
  "copilot",
  "gemini",
  "kimi",
  "pi",
  "kiro",
  "deepseek-harness",
  "qwen-code",
  "grok",
  "goose",
  "cline",
  "devin",
  "cursor",
  "omp",
  "qoder",
  "hermes",
] as const;

const HERO_SHOWCASE_RANK = new Map<string, number>(HERO_SHOWCASE_DEFAULTS.map((id, idx) => [id, idx]));

/** Icons whose source SVG includes an opaque rounded-square backplate (kept out of the borderless showcase). */
const HERO_BOXED_EXECUTORS = new Set(["codebuddy", "codebuddy-code"]);

interface FeaturedExecutorItem {
  id: string;
  name: string;
  mono: boolean;
}

function pickFeaturedExecutors(executors: ExecutorInfo[], count: number): FeaturedExecutorItem[] {
  const nameById = new Map<string, string>();
  const readyIds: string[] = [];
  const otherIds: string[] = [];

  for (const e of executors) {
    nameById.set(e.id, e.name);
    if (e.id === "ramulus" || HERO_BOXED_EXECUTORS.has(e.id)) continue;
    if (!agentLogo(e.id)) continue;
    if (e.readiness.status === "ready" || e.readiness.status === "partial") {
      readyIds.push(e.id);
    } else {
      otherIds.push(e.id);
    }
  }

  const byShowcaseRank = (a: string, b: string) =>
    (HERO_SHOWCASE_RANK.get(a) ?? HERO_SHOWCASE_DEFAULTS.length) -
    (HERO_SHOWCASE_RANK.get(b) ?? HERO_SHOWCASE_DEFAULTS.length);
  readyIds.sort(byShowcaseRank);
  otherIds.sort(byShowcaseRank);

  const picked: FeaturedExecutorItem[] = [];
  const seen = new Set<string>();
  const add = (id: string) => {
    if (picked.length >= count || seen.has(id) || id === "ramulus" || HERO_BOXED_EXECUTORS.has(id)) return;
    const logo = agentLogo(id);
    if (!logo || logo.ramulus) return;
    seen.add(id);
    picked.push({
      id,
      name: EXECUTOR_NAMES[id] ?? nameById.get(id) ?? id,
      mono: Boolean(logo.mono),
    });
  };

  for (const id of readyIds) add(id);
  for (const id of otherIds) add(id);
  for (const id of HERO_SHOWCASE_DEFAULTS) add(id);

  // Preserve curated showcase rank within color/mono groups, then interleave for balanced optical cadence.
  const colorItems = picked.filter((item) => !item.mono).sort((a, b) => byShowcaseRank(a.id, b.id));
  const monoItems = picked.filter((item) => item.mono).sort((a, b) => byShowcaseRank(a.id, b.id));
  const balanced: FeaturedExecutorItem[] = [];
  const maxLen = Math.max(colorItems.length, monoItems.length);
  for (let i = 0; i < maxLen; i += 1) {
    const c = colorItems[i];
    const m = monoItems[i];
    if (c) balanced.push(c);
    if (m) balanced.push(m);
  }
  return balanced.slice(0, count);
}
