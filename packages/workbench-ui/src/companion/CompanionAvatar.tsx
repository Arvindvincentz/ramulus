// Living Companion Avatar: 17-species head-only multi-layer GPU-composited porcelain puppet engine +
// head-native multi-slot accessories, 9 redesigned head poses, independent left/right ear rigs,
// 3D head rotation and independent pupil tracking, organic blinking, Host-backed custom avatars (still/animated,
// multi-state stickers, custom spritesheets, and layered SVG puppets), plus legacy customImage.
import "./companion-avatar.css";
import {
  avatarStyle,
  getCompanionAccessory,
  getCompanionSpecies,
  resolveCompanionAccessories,
  resolveCompanionPalette,
  resolveCustomPoseSlot,
} from "@ramulus/companion";
import type {
  CompanionAppearance,
  CompanionAvatarCrop,
  CompanionAvatarMotionStyle,
  CompanionCustomAvatar,
  CompanionPoseState,
} from "@ramulus/core";
import { DEFAULT_COMPANION_AVATAR_STYLE } from "@ramulus/core";
import { type CSSProperties, memo, useId, useMemo } from "react";
import { AccessoryGradientDefs, CompanionAccessoriesLayer, DEFAULT_CUSTOM_ANCHORS } from "./accessories.tsx";
import { useCompanionGaze } from "./companion-attention.ts";
import { useCompanionAvatarAssetUrls } from "./companion-avatar-assets.ts";
import { useOrganicBlink } from "./companion-motion.ts";
import { PortraitSurface } from "./PortraitSurface.tsx";
import { preparedSubject, useSubjectMask } from "./portrait-subject.ts";
import { SPECIES_RIG_META, SpeciesArtwork } from "./species.tsx";

export type { CompanionPoseState };

export type CompanionPatTier = "gentle" | "delighted" | "cozy";

export interface CompanionAvatarProps {
  appearance: CompanionAppearance;
  state?: CompanionPoseState;
  /** Square head portrait width & height in CSS pixels (192×192 1:1 viewBox). */
  size?: number;
  /** Shows a subtle colorway-matched ambient halo behind the Companion. */
  glow?: boolean;
  /** Triggers a brief joyful hop + sparkle reaction (e.g. when patted or task completed). */
  patted?: boolean;
  /** Escalation tier for pat reactions (`gentle`, `delighted` on combo 3+, `cozy` on hold release). */
  patTier?: CompanionPatTier;
  /** Soft clay-porcelain cheek squish while pointer is pressed & held on a hero stage. */
  squished?: boolean;
  /**
   * Motion tier:
   * - `"calm"` (default): single-SVG zero-idle-loop rendering for chrome, sidebar lists, message streams,
   *   and studio grids; uses GPU-composited whole-surface motion only on `running`, `thinking`, `wave`,
   *   `celebrate`, `patted`, or hover.
   * - `"hero"`: focal showcase stage promoted to a multi-layer GPU-composited head puppet with independent
   *   cushion shadow, left/right ear choreography, 3D head rotation and independent pupil tracking, organic blink, and accessory inertia.
   */
  motion?: "calm" | "hero";
  /** Look toward this Companion’s visible work and input controls on live surfaces. */
  followWork?: boolean;
  companionId?: string | null | undefined;
  /** Optional local preview URL map (`slot -> objectUrl`) used by Look Studio before uploading to Host. */
  previewUrls?: Readonly<Record<string, string>> | null | undefined;
  /** Optional class name on the outer wrapper. */
  className?: string;
}

/** Pure HTML GPU-composited state & emotion micro-FX layer (zero inner-SVG animations). */
function CompanionStateFxOverlay({
  pose,
  palette,
  motion,
  patTier = "gentle",
  compact,
}: {
  pose: CompanionPoseState;
  palette: ReturnType<typeof resolveCompanionPalette>;
  motion: "calm" | "hero";
  patTier?: CompanionPatTier;
  compact: boolean;
}) {
  const fxVars = {
    "--companion-dot-1": palette.glow,
    "--companion-dot-2": palette.coat,
    "--companion-dot-3": palette.accent,
    "--companion-blush": palette.blush,
    "--companion-ink": palette.coatDark,
  } as CSSProperties;

  if (pose === "running") {
    return (
      <span className="companion-work-dots" style={fxVars} aria-hidden="true">
        <span className="companion-work-dot d1" />
        <span className="companion-work-dot d2" />
        <span className="companion-work-dot d3" />
      </span>
    );
  }

  if (pose === "thinking") {
    return (
      <span className="companion-work-dots is-thinking" style={fxVars} aria-hidden="true">
        <span className="companion-think-pearl p1" />
        <span className="companion-think-pearl p2" />
        <span className="companion-think-pearl p3" />
      </span>
    );
  }

  if (compact) return null;

  if (pose === "wave" || pose === "celebrate") {
    const isCelebrate = pose === "celebrate";
    return (
      <span
        className={`companion-fx-overlay is-happy${isCelebrate ? " is-celebrate" : ""}${patTier === "delighted" ? " is-delighted" : ""}`}
        style={fxVars}
        aria-hidden="true"
      >
        <span className="companion-fx-spark s1" />
        <span className="companion-fx-spark s2" />
        {isCelebrate || patTier === "delighted" ? <span className="companion-fx-spark s3" /> : null}
        {motion === "hero" && !isCelebrate ? <span className="companion-fx-heart h1" /> : null}
        {motion === "hero" && patTier === "delighted" ? <span className="companion-fx-heart h2" /> : null}
      </span>
    );
  }

  if (pose === "sleeping") {
    return (
      <span className="companion-fx-overlay is-sleep" style={fxVars} aria-hidden="true">
        <span className="companion-sleep-z z1">z</span>
        <span className="companion-sleep-z z2">z</span>
      </span>
    );
  }

  if (pose === "waiting") {
    return (
      <span className="companion-fx-overlay is-wait" style={fxVars} aria-hidden="true">
        <span className="companion-wait-badge">?</span>
      </span>
    );
  }

  if (pose === "failed" && motion === "hero") {
    return (
      <span className="companion-fx-overlay is-failed" style={fxVars} aria-hidden="true">
        <span className="companion-fail-dew" />
      </span>
    );
  }

  return null;
}

function resolveSpriteRow(customAvatar: CompanionCustomAvatar, pose: CompanionPoseState) {
  const states = customAvatar.spriteSheet?.states;
  if (!states) return null;
  const fallback: Record<CompanionPoseState, readonly string[]> = {
    idle: ["idle"],
    listening: ["listening", "idle"],
    thinking: ["thinking", "running", "idle"],
    running: ["running", "thinking", "idle"],
    waiting: ["waiting", "idle"],
    celebrate: ["celebrate", "wave", "idle"],
    wave: ["wave", "celebrate", "idle"],
    failed: ["failed", "waiting", "idle"],
    sleeping: ["sleeping", "idle"],
  };
  for (const key of fallback[pose]) {
    const found = states[key];
    if (found) return found;
  }
  return Object.values(states)[0] ?? null;
}

const defaultSubjectCrop: CompanionAvatarCrop = { mask: "subject", scale: 1, offsetX: 0, offsetY: 0 } as const;

export const CompanionAvatar = memo(function CompanionAvatar({
  appearance,
  state = "idle",
  size = 56,
  glow = false,
  patted = false,
  patTier = "gentle",
  squished = false,
  motion = "calm",
  followWork = false,
  companionId,
  previewUrls,
  className = "",
}: CompanionAvatarProps) {
  const rawUid = useId();
  const uid = rawUid.replace(/[^a-zA-Z0-9_-]/g, "");
  const effectivePose: CompanionPoseState = patted ? "wave" : state;
  const compact = size <= 36;
  const species = getCompanionSpecies(appearance.speciesId);
  const accessoryIds = useMemo(() => resolveCompanionAccessories(appearance), [appearance]);
  const palette = useMemo(() => resolveCompanionPalette(appearance), [appearance]);
  const motionStyle: CompanionAvatarMotionStyle =
    appearance.customAvatar?.motionStyle ?? appearance.motionStyle ?? "poised";
  const eyeStyle = appearance.eyeStyle ?? "default";

  const customAvatar = appearance.customAvatar ?? null;
  const { root, frame, active } = useCompanionGaze(
    motion === "hero" && motionStyle !== "still",
    effectivePose,
    followWork ? companionId : null,
  );
  const presentation = customAvatar
    ? avatarStyle(customAvatar)
    : (appearance.frameStyle ?? DEFAULT_COMPANION_AVATAR_STYLE);
  const heroProps = {
    "data-presentation": presentation,
    ...(motion === "hero" ? { ref: root, "data-motion-hidden": active ? undefined : "true" } : {}),
  };
  const crop = customAvatar?.crop ?? defaultSubjectCrop;
  const portraitEyes = customAvatar?.pivots?.portraitEyes;
  const rendition = useMemo(
    () =>
      customAvatar?.kind === "still" && customAvatar.hasThumb && presentation === "subject" && !previewUrls?.idle
        ? preparedSubject(crop, portraitEyes)
        : null,
    [customAvatar?.kind, customAvatar?.hasThumb, presentation, previewUrls?.idle, crop, portraitEyes],
  );
  const compactThumb =
    compact && !previewUrls?.idle && customAvatar?.hasThumb && !crop.subjectThumb && (crop.sourceThumb || !crop.mask);
  const canBlink =
    active &&
    !patted &&
    effectivePose !== "sleeping" &&
    effectivePose !== "wave" &&
    effectivePose !== "celebrate" &&
    effectivePose !== "failed" &&
    (!customAvatar || customAvatar.kind === "layered_svg") &&
    !appearance.customImage;
  const blinking = useOrganicBlink(canBlink);

  // Determine which Host custom avatar slots need URLs right now
  const neededSlots = useMemo(() => {
    if (!customAvatar) return [] as string[];
    if (compactThumb || rendition) return ["thumb"];
    if (customAvatar.kind === "spritesheet") return ["sheet"];
    if (customAvatar.kind === "layered_svg") {
      return customAvatar.slots;
    }
    const poseSlot = resolveCustomPoseSlot(effectivePose, customAvatar.slots);
    const out: string[] = [];
    if (poseSlot) out.push(poseSlot);
    if (poseSlot !== "idle" && customAvatar.slots.includes("idle")) out.push("idle");
    return out;
  }, [compactThumb, rendition, customAvatar, effectivePose]);

  const assetUrls = useCompanionAvatarAssetUrls({
    companionId,
    customAvatar,
    slots: neededSlots,
    previewOverrides: previewUrls,
    progressive: !compact && !previewUrls && !crop.subjectThumb,
  });

  const activeSlot = customAvatar ? resolveCustomPoseSlot(effectivePose, customAvatar.slots) : null;
  const usingRendition = Boolean(rendition && assetUrls.thumb);
  const fullUrl = usingRendition
    ? assetUrls.thumb
    : compactThumb
      ? undefined
      : ((activeSlot ? assetUrls[activeSlot] : undefined) ?? assetUrls.idle);
  const activeUrl = fullUrl ?? (crop.subjectThumb ? undefined : assetUrls.thumb);
  const maskSource = customAvatar
    ? customAvatar.kind === "still" || customAvatar.kind === "stickers"
      ? activeUrl
      : undefined
    : appearance.customImageKind !== "atlas"
      ? (appearance.customImage ?? undefined)
      : undefined;
  const mask = useSubjectMask(
    !usingRendition && presentation === "subject" ? maskSource : undefined,
    crop,
    portraitEyes,
  );
  const subjectStatus =
    presentation === "subject" && maskSource
      ? mask || usingRendition
        ? "ready"
        : mask === null
          ? "unavailable"
          : "pending"
      : undefined;
  const subjectStyle: CSSProperties | undefined = mask
    ? {
        maskImage: `url("${mask.url}")`,
        maskSize: "100% 100%",
        transformOrigin: "center",
        transform: `translate(${crop.offsetX + mask.x * crop.scale}%, ${crop.offsetY + mask.y * crop.scale}%) scale(${crop.scale * mask.scale})`,
      }
    : undefined;
  const baseStyle = {
    "--pw": `${size}px`,
    "--companion-glow": palette.glow,
  } as CSSProperties;

  const wrapperClasses = (modeClass: string) =>
    `companion-avatar ${modeClass}${glow ? " has-glow" : ""}${patted ? " is-patted" : ""}${squished ? " is-squished" : ""}${className ? ` ${className}` : ""}`;

  // ── 1. Host-backed Custom Avatar (still / stickers / spritesheet / layered_svg) ──
  if (customAvatar) {
    const cropStyle = {
      "--ca-scale": String(crop.scale ?? 1),
      "--ca-ox": `${crop.offsetX ?? 0}%`,
      "--ca-oy": `${crop.offsetY ?? 0}%`,
    } as CSSProperties;
    const portraitStyle = subjectStyle ?? (fullUrl || crop.sourceThumb ? cropStyle : undefined);
    const showFx = customAvatar.showEffects !== false;
    const showAcc = Boolean(customAvatar.allowAccessories && accessoryIds.length > 0 && !compact);

    if (customAvatar.kind === "spritesheet" && !compactThumb) {
      const sheetUrl = assetUrls.sheet;
      const spec = customAvatar.spriteSheet;
      const rowSpec = resolveSpriteRow(customAvatar, effectivePose);
      if (sheetUrl && spec && rowSpec) {
        const frames = Math.max(1, Math.min(spec.cols, rowSpec.frames));
        const animateRow = motionStyle !== "still" && frames > 1 && (motion === "hero" || effectivePose !== "idle");
        const spriteStyle = {
          ...cropStyle,
          backgroundImage: `url(${JSON.stringify(sheetUrl)})`,
          "--ss-cols": String(spec.cols),
          "--ss-rows": String(spec.rows),
          "--ss-row": String(Math.min(spec.rows - 1, rowSpec.row)),
          "--ss-still": String(Math.min(spec.cols - 1, rowSpec.stillFrame)),
          "--ss-end": String(Math.max(0, frames - 1)),
          "--ss-steps": String(Math.max(1, frames)),
          "--ss-dur": `${(frames / Math.max(1, rowSpec.fps)).toFixed(3)}s`,
          "--ss-iter": rowSpec.loop ? "infinite" : "1",
        } as CSSProperties;

        return (
          <span
            {...heroProps}
            className={wrapperClasses("is-custom-sheet")}
            data-state={effectivePose}
            data-motion={motion}
            data-temperament={motionStyle}
            data-frame={customAvatar.frameMode}
            data-compact={compact ? "true" : undefined}
            style={baseStyle}
            aria-hidden="true"
          >
            {motion === "hero" && (presentation === "subject" || presentation === "original") ? (
              <span className="companion-layer-shadow" />
            ) : null}
            <span className="companion-custom-frame" data-frame={customAvatar.frameMode}>
              <span className={`companion-custom-sheet${animateRow ? " is-anim" : ""}`} style={spriteStyle} />
            </span>
            {showAcc ? (
              <svg
                className="companion-svg companion-layer companion-layer-acc"
                viewBox="0 0 192 192"
                width="192"
                height="192"
                aria-hidden="true"
              >
                <defs>
                  <AccessoryGradientDefs uid={uid} />
                </defs>
                <CompanionAccessoriesLayer
                  accessoryIds={accessoryIds}
                  anchors={DEFAULT_CUSTOM_ANCHORS}
                  uid={uid}
                  accentById={(id) => getCompanionAccessory(id).accent}
                />
              </svg>
            ) : null}
            {showFx ? (
              <CompanionStateFxOverlay
                pose={effectivePose}
                palette={palette}
                motion={motion}
                patTier={patTier}
                compact={compact}
              />
            ) : null}
          </span>
        );
      }
    }

    if (customAvatar.kind === "layered_svg" && !compactThumb) {
      const hasLayeredAssets = Boolean(assetUrls.body || assetUrls.head);
      if (hasLayeredAssets) {
        const pivots = customAvatar.pivots;
        const tailPivot = pivots?.tail ?? [130, 156];
        const headPivot = pivots?.head ?? [96, 134];
        const eyesY = pivots?.eyes?.[1] ?? 108;
        const eyeSlot =
          effectivePose === "sleeping"
            ? (assetUrls.eyes_sleep ?? assetUrls.eyes_closed ?? assetUrls.eyes_open)
            : effectivePose === "wave" || effectivePose === "celebrate"
              ? (assetUrls.eyes_happy ?? assetUrls.eyes_open)
              : effectivePose === "failed"
                ? (assetUrls.eyes_oops ?? assetUrls.eyes_open)
                : blinking && assetUrls.eyes_closed
                  ? assetUrls.eyes_closed
                  : assetUrls.eyes_open;
        const useScaleBlink = blinking && !assetUrls.eyes_closed && Boolean(assetUrls.eyes_open);

        return (
          <span
            {...heroProps}
            className={wrapperClasses("is-layered-custom is-puppet")}
            data-state={effectivePose}
            data-motion={motion}
            data-temperament={motionStyle}
            data-pat-tier={patted ? patTier : undefined}
            data-compact={compact ? "true" : undefined}
            style={
              {
                ...baseStyle,
                ...cropStyle,
                "--tail-ox": `${(tailPivot[0] / 192) * 100}%`,
                "--tail-oy": `${(tailPivot[1] / 208) * 100}%`,
                "--head-ox": `${(headPivot[0] / 192) * 100}%`,
                "--head-oy": `${(headPivot[1] / 208) * 100}%`,
                "--eye-oy": `${(eyesY / 208) * 100}%`,
              } as CSSProperties
            }
            aria-hidden="true"
          >
            {motion === "hero" ? <span className="companion-layer-shadow" /> : null}
            <span className="companion-puppet-rig">
              <span className="companion-head-turn">
                {assetUrls.tail ? (
                  <img className="companion-layer companion-layer-back" src={assetUrls.tail} alt="" draggable={false} />
                ) : null}
                {assetUrls.body ? (
                  <img className="companion-layer companion-layer-body" src={assetUrls.body} alt="" draggable={false} />
                ) : null}
                {assetUrls.ears ? (
                  <img className="companion-layer companion-layer-ears" src={assetUrls.ears} alt="" draggable={false} />
                ) : null}
                {assetUrls.head ? (
                  <img className="companion-layer companion-layer-head" src={assetUrls.head} alt="" draggable={false} />
                ) : null}
                {assetUrls.mouth ? (
                  <img
                    className="companion-layer companion-layer-face"
                    src={assetUrls.mouth}
                    alt=""
                    draggable={false}
                  />
                ) : null}
                {eyeSlot ? (
                  <img
                    className="companion-layer companion-layer-eyes"
                    data-blink={useScaleBlink ? "closed" : undefined}
                    src={eyeSlot}
                    alt=""
                    draggable={false}
                  />
                ) : null}
                {assetUrls.acc ? (
                  <img className="companion-layer companion-layer-acc" src={assetUrls.acc} alt="" draggable={false} />
                ) : null}
                {showAcc ? (
                  <svg
                    className="companion-svg companion-layer companion-layer-acc"
                    viewBox="0 0 192 192"
                    width="192"
                    height="192"
                    aria-hidden="true"
                  >
                    <defs>
                      <AccessoryGradientDefs uid={uid} />
                    </defs>
                    <CompanionAccessoriesLayer
                      accessoryIds={accessoryIds}
                      anchors={DEFAULT_CUSTOM_ANCHORS}
                      uid={uid}
                      accentById={(id) => getCompanionAccessory(id).accent}
                    />
                  </svg>
                ) : null}
              </span>
            </span>
            {showFx ? (
              <CompanionStateFxOverlay
                pose={effectivePose}
                palette={palette}
                motion={motion}
                patTier={patTier}
                compact={compact}
              />
            ) : null}
          </span>
        );
      }
    }

    // `still` or `stickers` (or compact `thumb` for any custom avatar kind)

    if (activeUrl) {
      return (
        <span
          {...heroProps}
          className={wrapperClasses("is-still is-custom-asset")}
          data-subject={subjectStatus}
          data-prepared={usingRendition || undefined}
          data-state={effectivePose}
          data-motion={motion}
          data-temperament={motionStyle}
          data-frame={customAvatar.frameMode}
          data-pat-tier={patted ? patTier : undefined}
          data-compact={compact ? "true" : undefined}
          style={baseStyle}
          aria-hidden="true"
        >
          {motion === "hero" && (presentation === "subject" || presentation === "original") ? (
            <span className="companion-layer-shadow" />
          ) : null}
          <span className="companion-portrait-turn">
            <span className="companion-custom-frame" data-frame={customAvatar.frameMode}>
              {active && fullUrl ? (
                <PortraitSurface
                  src={activeUrl}
                  pose={effectivePose}
                  cover={presentation !== "original" && presentation !== "subject"}
                  size={size}
                  eyes={usingRendition ? rendition?.eyes : customAvatar.kind === "still" ? portraitEyes : undefined}
                  frame={frame}
                  style={portraitStyle}
                />
              ) : (
                <img className="companion-custom-img" src={activeUrl} alt="" draggable={false} style={portraitStyle} />
              )}
            </span>
            {showAcc ? (
              <svg
                className="companion-svg companion-layer companion-layer-acc"
                viewBox="0 0 192 192"
                width="192"
                height="192"
                aria-hidden="true"
              >
                <defs>
                  <AccessoryGradientDefs uid={uid} />
                </defs>
                <CompanionAccessoriesLayer
                  accessoryIds={accessoryIds}
                  anchors={DEFAULT_CUSTOM_ANCHORS}
                  uid={uid}
                  accentById={(id) => getCompanionAccessory(id).accent}
                />
              </svg>
            ) : null}
          </span>
          {showFx ? (
            <CompanionStateFxOverlay
              pose={effectivePose}
              palette={palette}
              motion={motion}
              patTier={patTier}
              compact={compact}
            />
          ) : null}
        </span>
      );
    }
    // If asset URLs are still loading (or offline without cache), fall through cleanly to built-in species!
  }

  // ── 2. Legacy inline `appearance.customImage` (still portrait or 8x11 atlas) ──
  if (appearance.customImage) {
    if (appearance.customImageKind === "atlas") {
      return (
        <span
          {...heroProps}
          className={wrapperClasses("is-sprite")}
          data-state={effectivePose}
          data-motion={motion}
          data-compact={compact ? "true" : undefined}
          style={baseStyle}
          aria-hidden="true"
        >
          <span
            className="companion-sprite-frame"
            style={{ backgroundImage: `url(${JSON.stringify(appearance.customImage)})` }}
          />
        </span>
      );
    }
    return (
      <span
        {...heroProps}
        className={wrapperClasses("is-still")}
        data-subject={subjectStatus}
        data-state={effectivePose}
        data-motion={motion}
        data-temperament={motionStyle}
        data-compact={compact ? "true" : undefined}
        style={baseStyle}
        aria-hidden="true"
      >
        {motion === "hero" ? <span className="companion-layer-shadow" /> : null}
        <span className="companion-portrait-turn">
          <span
            className="companion-custom-frame"
            data-frame={presentation === "circle" ? "medallion" : presentation === "square" ? "squircle" : "cutout"}
          >
            {active ? (
              <PortraitSurface
                src={appearance.customImage}
                style={subjectStyle}
                cover={presentation !== "original" && presentation !== "subject"}
                size={size}
                frame={frame}
              />
            ) : (
              <img
                className="companion-custom-img"
                src={appearance.customImage}
                style={subjectStyle}
                alt=""
                draggable={false}
              />
            )}
          </span>
        </span>
      </span>
    );
  }

  const rigMeta = SPECIES_RIG_META[species.id];
  const anchors = rigMeta.anchors;

  // ── 3. Hero Multi-Layer GPU-Composited Head Puppet (independent ears + 3D head turn) ──
  if (motion === "hero") {
    const heroStyle = {
      ...baseStyle,
      "--ear-l-ox": `${(rigMeta.earLPivot[0] / 192) * 100}%`,
      "--ear-l-oy": `${(rigMeta.earLPivot[1] / 192) * 100}%`,
      "--ear-r-ox": `${(rigMeta.earRPivot[0] / 192) * 100}%`,
      "--ear-r-oy": `${(rigMeta.earRPivot[1] / 192) * 100}%`,
      "--head-ox": `${(rigMeta.headPivot[0] / 192) * 100}%`,
      "--head-oy": `${(rigMeta.headPivot[1] / 192) * 100}%`,
      "--eye-oy": `${(rigMeta.eyeY / 192) * 100}%`,
    } as CSSProperties;

    const earLayers = rigMeta.hasEars ? (
      <>
        <svg
          className="companion-svg companion-layer companion-layer-ear-l"
          viewBox="0 0 192 192"
          width="192"
          height="192"
          aria-hidden="true"
        >
          <SpeciesArtwork speciesId={species.id} pose="idle" p={palette} uid={`${uid}-el`} layer="earL" />
        </svg>
        {species.id !== "penguin" ? (
          <svg
            className="companion-svg companion-layer companion-layer-ear-r"
            viewBox="0 0 192 192"
            width="192"
            height="192"
            aria-hidden="true"
          >
            <SpeciesArtwork speciesId={species.id} pose="idle" p={palette} uid={`${uid}-er`} layer="earR" />
          </svg>
        ) : null}
      </>
    ) : null;

    return (
      <span
        {...heroProps}
        className={wrapperClasses("is-svg is-puppet")}
        data-state={effectivePose}
        data-motion="hero"
        data-temperament={motionStyle}
        data-ear-motion={rigMeta.earMotion}
        data-ear-placement={rigMeta.earPlacement}
        data-pat-tier={patted ? patTier : undefined}
        data-compact={compact ? "true" : undefined}
        data-species={species.id}
        style={heroStyle}
        aria-hidden="true"
      >
        {/* Layer 0: Soft floating cushion shadow beneath the head */}
        <span className="companion-layer-shadow" />

        {/* Whole-head rig motion wrapper (handles float, hop, listening lean, sleep settle, squish) */}
        <span className="companion-puppet-rig">
          <span className="companion-head-turn">
            {/* Layer 1a: Independent back ears (hinged behind the head) */}
            {rigMeta.earPlacement === "back" ? earLayers : null}

            {/* Layer 2: Sculpted glazed porcelain head volume */}
            <svg
              className="companion-svg companion-layer companion-layer-head"
              viewBox="0 0 192 192"
              width="192"
              height="192"
              aria-hidden="true"
            >
              <SpeciesArtwork speciesId={species.id} pose="idle" p={palette} uid={`${uid}-h`} layer="head" />
            </svg>

            {active && size >= 52 ? (
              <PortraitSurface preset={JSON.stringify([species.id, palette])} frame={frame} size={size} />
            ) : null}

            {/* Layer 1b: Independent front-draping lop ears (e.g. Lop Bunny) */}
            {rigMeta.earPlacement === "front" ? earLayers : null}

            {/* Layer 3: Independent face features (blush, whiskers, nose/beak, mouth — shifts forward with the muzzle) */}
            <svg
              className="companion-svg companion-layer companion-layer-face"
              viewBox="0 0 192 192"
              width="192"
              height="192"
              aria-hidden="true"
            >
              <SpeciesArtwork speciesId={species.id} pose={effectivePose} p={palette} uid={`${uid}-f`} layer="face" />
            </svg>

            <svg
              className="companion-svg companion-layer companion-layer-sockets"
              viewBox="0 0 192 192"
              data-blink={blinking ? "closed" : undefined}
              aria-hidden="true"
            >
              <SpeciesArtwork
                speciesId={species.id}
                pose={effectivePose}
                p={palette}
                uid={`${uid}-s`}
                layer="sockets"
                eyeStyle={eyeStyle}
              />
            </svg>

            {/* Layer 4: Independent iris layer (organic blink + deepest gaze parallax) */}
            <svg
              className="companion-svg companion-layer companion-layer-eyes"
              data-blink={blinking ? "closed" : undefined}
              viewBox="0 0 192 192"
              width="192"
              height="192"
              aria-hidden="true"
            >
              <SpeciesArtwork
                speciesId={species.id}
                pose={effectivePose}
                p={palette}
                uid={`${uid}-e`}
                layer="eyes"
                eyeStyle={eyeStyle}
              />
            </svg>

            {canBlink ? (
              <svg
                className="companion-svg companion-layer companion-layer-lids"
                viewBox="0 0 192 192"
                data-blink={blinking ? "closed" : undefined}
                aria-hidden="true"
              >
                <SpeciesArtwork speciesId={species.id} pose="sleeping" p={palette} uid={`${uid}-l`} layer="eyes" />
              </svg>
            ) : null}

            {/* Layer 5: Multi-slot head-native accessories with secondary follow-through */}
            {accessoryIds.length > 0 ? (
              <svg
                className="companion-svg companion-layer companion-layer-acc"
                viewBox="0 0 192 192"
                width="192"
                height="192"
                aria-hidden="true"
              >
                <defs>
                  <AccessoryGradientDefs uid={`${uid}-a`} />
                </defs>
                <CompanionAccessoriesLayer
                  accessoryIds={accessoryIds}
                  anchors={anchors}
                  uid={`${uid}-a`}
                  accentById={(id) => getCompanionAccessory(id).accent}
                />
              </svg>
            ) : null}
          </span>
        </span>
        {/* Layer 6: Pure HTML emotion & state micro-FX overlay */}
        <CompanionStateFxOverlay
          pose={effectivePose}
          palette={palette}
          motion="hero"
          patTier={patTier}
          compact={compact}
        />
      </span>
    );
  }

  // ── 4. Calm Single-SVG Head Portrait (compact chrome, sidebar lists, stream, studio grids) ──
  return (
    <span
      {...heroProps}
      className={wrapperClasses("is-svg")}
      data-state={effectivePose}
      data-motion="calm"
      data-temperament={motionStyle}
      data-compact={compact ? "true" : undefined}
      data-species={species.id}
      style={baseStyle}
      aria-hidden="true"
    >
      <svg className="companion-svg" viewBox="0 0 192 192" width="192" height="192" aria-hidden="true">
        <defs>
          <radialGradient id={`${uid}-shadow`} cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="#26221e" stopOpacity="0.16" />
            <stop offset="100%" stopColor="#26221e" stopOpacity="0" />
          </radialGradient>
          <AccessoryGradientDefs uid={uid} />
        </defs>

        {/* Subtle ambient cushion shadow (hidden at very small chrome icon sizes) */}
        {!compact ? (
          <ellipse className="companion-svg-shadow" cx="96" cy="176" rx="46" ry="7.5" fill={`url(#${uid}-shadow)`} />
        ) : null}

        {/* Head character layers */}
        <g className="companion-svg-rig">
          <SpeciesArtwork
            speciesId={species.id}
            pose={effectivePose}
            p={palette}
            uid={uid}
            layer="all"
            eyeStyle={eyeStyle}
          />
          <CompanionAccessoriesLayer
            accessoryIds={accessoryIds}
            anchors={anchors}
            uid={uid}
            accentById={(id) => getCompanionAccessory(id).accent}
          />
        </g>
      </svg>
      <CompanionStateFxOverlay
        pose={effectivePose}
        palette={palette}
        motion="calm"
        patTier={patTier}
        compact={compact}
      />
    </span>
  );
});
