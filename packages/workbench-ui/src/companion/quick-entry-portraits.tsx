import { getCompanionSpecies, resolveCompanionPalette } from "@ramulus/companion";
import type { CompanionSummary } from "@ramulus/core";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { SpeciesArtwork } from "./species.tsx";

const portraits = new WeakMap<CompanionSummary["appearance"], string>();

// Render only when the Companion picker opens. Pass images, never Host asset URLs or credentials,
// into the isolated window. Custom packs use their underlying species as an offline fallback.
export function quickEntryPortraits(companions: CompanionSummary[]) {
  const missing = companions.filter((p) => !portraits.has(p.appearance));
  if (missing.length) renderPortraits(missing);
  return companions.map((p) => portraits.get(p.appearance));
}

function renderPortraits(companions: CompanionSummary[]) {
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    flushSync(() =>
      root.render(
        companions.map(({ companionId, appearance }) => (
          <svg aria-hidden="true" key={companionId} xmlns="http://www.w3.org/2000/svg" viewBox="0 0 192 192">
            <SpeciesArtwork
              speciesId={getCompanionSpecies(appearance.speciesId).id}
              pose="idle"
              p={resolveCompanionPalette(appearance)}
              uid="portrait"
              {...(appearance.eyeStyle ? { eyeStyle: appearance.eyeStyle } : {})}
            />
          </svg>
        )),
      ),
    );
    companions.forEach(({ appearance }, i) => {
      const svg = container.children[i];
      if (svg) portraits.set(appearance, `data:image/svg+xml,${encodeURIComponent(svg.outerHTML)}`);
    });
  } finally {
    root.unmount();
  }
}
