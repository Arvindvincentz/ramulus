export const WORKBENCH_HOST_PROTOCOL = 1;
export const WORKBENCH_MIN_HOST_PROTOCOL = 1;

export interface NightlyHostBuildInfo {
  name: string | null;
  version: string | null;
  buildSha: string | null;
  compatibility: "unknown" | "compatible" | "host-outdated" | "client-outdated";
  supportsPreferencesV1: boolean | null;
}

/** Read additive Host build metadata while keeping legacy Host snapshots usable. */
export function readNightlyHostBuildInfo(host: unknown): NightlyHostBuildInfo | null {
  if (!host || typeof host !== "object") return null;
  const value = host as Record<string, unknown>;
  const name = typeof value.name === "string" ? value.name : null;
  const version = typeof value.version === "string" ? value.version : null;
  const buildSha = typeof value.buildSha === "string" ? value.buildSha : null;
  const raw = value.compatibility;
  if (!raw || typeof raw !== "object") {
    return { name, version, buildSha, compatibility: "unknown", supportsPreferencesV1: null };
  }
  const compatibility = raw as Record<string, unknown>;
  const features = compatibility.features;
  if (
    !Number.isInteger(compatibility.protocol) ||
    !Number.isInteger(compatibility.minClientProtocol) ||
    !Array.isArray(features) ||
    !features.every((feature) => typeof feature === "string")
  ) {
    return { name, version, buildSha, compatibility: "unknown", supportsPreferencesV1: null };
  }
  const protocol = compatibility.protocol as number;
  const minClientProtocol = compatibility.minClientProtocol as number;
  const compatibilityStatus =
    protocol < WORKBENCH_MIN_HOST_PROTOCOL
      ? "host-outdated"
      : minClientProtocol > WORKBENCH_HOST_PROTOCOL
        ? "client-outdated"
        : "compatible";
  return {
    name,
    version,
    buildSha,
    compatibility: compatibilityStatus,
    supportsPreferencesV1: features.includes("preferences-v1"),
  };
}

export function formatBuildDate(value: string, locale: string): string {
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return value;
  return new Intl.DateTimeFormat(locale, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZone: "UTC",
    timeZoneName: "short",
  }).format(timestamp);
}
