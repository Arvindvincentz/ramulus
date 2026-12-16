import type { CompanionAvatarCrop, CompanionAvatarFrameMode, CompanionAvatarStyle } from "@ramulus/core";

type Framing = { frameMode: CompanionAvatarFrameMode; crop: CompanionAvatarCrop };

export function avatarStyle({ frameMode, crop }: Framing): CompanionAvatarStyle {
  if (frameMode === "medallion") return "circle";
  if (frameMode === "squircle") return "square";
  return crop.mask ?? "original";
}

/** Preserve the v1 frame enum for older Hosts and clients. Keep the original
 * selection so returning to the subject view doesn't require tracing it again. */
export function avatarFrame(style: CompanionAvatarStyle, crop: CompanionAvatarCrop): Framing {
  const { mask: _mask, ...rest } = crop;
  // A scene crop is not a useful zoom for a newly centered cutout.
  if (style === "subject" && crop.mask !== "subject") {
    rest.scale = 1;
    rest.offsetX = 0;
    rest.offsetY = 0;
  }
  return {
    frameMode: style === "circle" ? "medallion" : style === "square" ? "squircle" : "cutout",
    crop: style === "blend" || style === "subject" ? { ...rest, mask: style } : rest,
  };
}
