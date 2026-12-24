import type { UIEvent } from "react";

// For a table starting with a sticky header, the body overlaps it by exactly
// scrollTop. Clip the body once, including row backgrounds and selection marks.
export function clipTableBody({ currentTarget }: UIEvent<HTMLElement>) {
  const body = currentTarget.querySelector<HTMLElement>(":scope > table > tbody");
  if (!body) return;
  const top = currentTarget.scrollTop;
  body.style.clipPath = top > 0 ? `inset(${top}px 0 0)` : "";
}
