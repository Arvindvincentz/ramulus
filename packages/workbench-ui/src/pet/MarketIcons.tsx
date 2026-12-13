// Rich visual icons for Marketplace & Extensions cards:
// delegates brand SVGs to the shared ServiceBrandIcon library, plus live PetAvatar thumbnails
// for Templates/Skins/Previews and concentric-tile icons for Skills/Triggers/Notifications/MCP.
import {
  DEFAULT_PET_APPEARANCE,
  type PetAppearance,
  type PetMarketPack,
  type PetMarketPackCategory,
} from "@ramulus/core";
import { getPetSpecies } from "@ramulus/pet";
import { Icon, type IconName } from "../icons.tsx";
import { normalizeServiceBrand, type ServiceBrandSlug, ServiceBrandSvg } from "../ui/ServiceBrandIcon.tsx";
import { PetAvatar } from "./PetAvatar.tsx";

export type MarketBrandSlug = ServiceBrandSlug;

export function normalizeBrandSlug(raw: string): MarketBrandSlug | null {
  return normalizeServiceBrand(raw);
}

export function BrandSvg({ slug, className = "mkt-tile-svg" }: { slug: MarketBrandSlug; className?: string }) {
  return <ServiceBrandSvg slug={slug} className={className} />;
}

function tileToneForCategory(category: PetMarketPackCategory): string {
  switch (category) {
    case "triggerPreset":
    case "notificationPreset":
      return "tone-amber";
    case "skill":
      return "tone-jade";
    case "connector":
    case "mcp":
      return "tone-accent";
    default:
      return "tone-accent";
  }
}

function fallbackIconForPack(pack: Pick<PetMarketPack, "category" | "iconRef">): IconName {
  const ref = pack.iconRef.toLowerCase();
  if (ref === "sunrise" || ref === "schedule") return "calendarClock";
  if (ref === "radar") return "spark";
  if (ref === "bell" || pack.category === "notificationPreset") return "volume";
  if (pack.category === "connector") return "link";
  if (ref === "plug" || pack.category === "mcp") return "suites";
  if (ref === "sparkles" || pack.category === "skill") return "sparkles";
  if (pack.category === "triggerPreset") return "spark";
  return "puzzle";
}

function resolvePreviewAppearance(pack: PetMarketPack): PetAppearance {
  if (pack.previewAppearance) return pack.previewAppearance;
  const sp = getPetSpecies(pack.iconRef || "ramulus");
  return {
    ...DEFAULT_PET_APPEARANCE,
    speciesId: sp.id,
    colorwayId: sp.defaultColorwayId,
    accessoryId: sp.defaultAccessoryId,
  };
}

/** Concentric inner tile icon for any Pet Marketplace pack (brand SVG, live PetAvatar, or category tile). */
export function MarketPackIcon({ pack, size = 48 }: { pack: PetMarketPack; size?: number }) {
  if (
    pack.iconKind === "pet_avatar" ||
    pack.category === "petTemplate" ||
    pack.category === "petSkin" ||
    pack.category === "preview"
  ) {
    const appearance = resolvePreviewAppearance(pack);
    return (
      <span className="mkt-tile is-avatar" style={{ width: size, height: size }} aria-hidden="true">
        <PetAvatar appearance={appearance} state="idle" size={Math.max(32, size - 6)} />
      </span>
    );
  }

  const brand =
    normalizeBrandSlug(pack.composioToolkit ?? "") ?? normalizeBrandSlug(pack.iconRef) ?? normalizeBrandSlug(pack.slug);
  if (brand) {
    return (
      <span className="mkt-tile is-brand" style={{ width: size, height: size }} aria-hidden="true">
        <BrandSvg slug={brand} />
      </span>
    );
  }

  const tone = tileToneForCategory(pack.category);
  return (
    <span className={`mkt-tile ${tone}`} style={{ width: size, height: size }} aria-hidden="true">
      <Icon name={fallbackIconForPack(pack)} cls="md" />
    </span>
  );
}
