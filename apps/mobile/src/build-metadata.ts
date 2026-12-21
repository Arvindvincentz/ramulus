export interface MobileBuildEnvironment {
  VITE_RAMULUS_DISTRIBUTION?: string;
  VITE_RAMULUS_RELEASE_VERSION?: string;
  VITE_RAMULUS_BUILD_SHA?: string;
  VITE_RAMULUS_BUILD_DATE?: string;
  VITE_RAMULUS_RELEASE_SUMMARY?: string;
}

export interface MobileNightlyBuildMetadata {
  distribution: "nightly";
  buildSha?: string;
  buildDate?: string;
  buildSummary?: string;
}

export function isNightlyDistribution(distribution: string | undefined): boolean {
  return distribution === "nightly";
}

export function getMobileUrlScheme(distribution: string | undefined): "ramulus" | "ramulus-nightly" {
  return isNightlyDistribution(distribution) ? "ramulus-nightly" : "ramulus";
}

export function createMobileDeepLink(path: string, distribution: string | undefined): string {
  return `${getMobileUrlScheme(distribution)}://${path.replace(/^\/+/, "")}`;
}

export function isMobileDeepLinkForDistribution(url: string, distribution: string | undefined): boolean {
  const match = /^(ramulus(?:-nightly)?:)\/\//i.exec(url.trim());
  return match?.[1]?.toLowerCase() === `${getMobileUrlScheme(distribution)}:`;
}

export function readMobileNightlyBuildMetadata(env: MobileBuildEnvironment): Partial<MobileNightlyBuildMetadata> {
  if (!isNightlyDistribution(env.VITE_RAMULUS_DISTRIBUTION)) return {};

  const buildSha = env.VITE_RAMULUS_BUILD_SHA?.trim();
  const buildDate = env.VITE_RAMULUS_BUILD_DATE?.trim();
  const buildSummary = env.VITE_RAMULUS_RELEASE_SUMMARY?.trim();
  return {
    distribution: "nightly",
    ...(buildSha ? { buildSha } : {}),
    ...(buildDate ? { buildDate } : {}),
    ...(buildSummary ? { buildSummary } : {}),
  };
}

export function parseNightlyVersionCode(version: string): number {
  const match = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)-nightly\.([1-9]\d*)$/.exec(version);
  if (!match) throw new Error(`Invalid Nightly Android version: ${version}`);

  const versionCode = Number(match[1]);
  if (!Number.isSafeInteger(versionCode) || versionCode > 2_100_000_000) {
    throw new Error(`Nightly Android versionCode is out of range: ${match[1]}`);
  }
  return versionCode;
}
