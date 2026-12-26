import type { CompanionBackdropPreset } from "@ramulus/core";
import { type CSSProperties, memo } from "react";
import { useCompanionBackdrop } from "./companion-backdrop.ts";

/** Keep photo edits and their inherited CSS variables out of the conversation tree. */
export const CompanionBackdropLayer = memo(function CompanionBackdropLayer({
  companionId,
  preset,
}: {
  companionId: string;
  preset: CompanionBackdropPreset;
}) {
  if (preset === "none") return null;
  if (preset === "custom") return <CustomPhoto key={companionId} companionId={companionId} />;
  return <div className="companion-backdrop-layer" data-preset={preset} aria-hidden="true" />;
});

function CustomPhoto({ companionId }: { companionId: string }) {
  const { customUrl, style } = useCompanionBackdrop(companionId, "custom");
  return (
    <div
      className="companion-backdrop-layer"
      data-preset="custom"
      aria-hidden="true"
      style={
        {
          backgroundImage: customUrl ? `url("${customUrl}")` : undefined,
          "--companion-bg-opacity": style.opacity,
          "--companion-bg-blur": `${style.blur}px`,
        } as CSSProperties
      }
    />
  );
}
