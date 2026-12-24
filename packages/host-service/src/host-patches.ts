import { createHash } from "node:crypto";
import { join } from "node:path";
import {
  acceptReleasePolicy,
  policyExpiry,
  RAMULUS_URLS,
  RELEASE_POLICY_MAX_BYTES,
  RELEASE_POLICY_PUBLIC_KEY,
  releaseSettings,
  verifyReleasePolicy,
} from "@ramulus/core";
import type { LocalHostInstance } from "./index.ts";
import {
  type ChannelsManifest,
  checkNightlyRelease,
  compareReleases,
  fetchJsonBounded,
  isHostRelease,
  isNightlyHost,
  type ReleaseAsset,
  selectChannelRelease,
} from "./maintenance-feed.ts";
import { installSource } from "./maintenance-releases.ts";
import { DESKTOP_PREFS_FILE } from "./paths.ts";
import { readJson, type ServiceConfig, serviceDir, writeJson } from "./private-state.ts";

export function patchConsent(config: ServiceConfig, current: string) {
  if (!isHostRelease(current) || isNightlyHost(current) !== (config.distribution === "nightly")) return false;
  try {
    if (!config.desktopEntry) {
      return (
        installSource(config) === "npm" &&
        readJson<{ enabled?: boolean }>(join(serviceDir(config.home), "patches.json"))?.enabled === true
      );
    }
    const prefs = readJson<Record<string, unknown>>(join(config.home, "desktop", DESKTOP_PREFS_FILE));
    return (
      prefs?.silentHostPatches === true &&
      prefs.autoUpgradeLocalHost === true &&
      (prefs.updateMode === "auto" || prefs.updateMode === "notify") &&
      (prefs.updateChannel === "beta" || (prefs.updateChannel === "stable" && !current.includes("-beta."))) &&
      typeof prefs.updatePausedUntil === "number" &&
      prefs.updatePausedUntil <= Date.now()
    );
  } catch {
    return false;
  }
}

export function isForwardPatch(current: string, target: string) {
  return (
    isHostRelease(current) &&
    isHostRelease(target) &&
    isNightlyHost(current) === isNightlyHost(target) &&
    (!isNightlyHost(current) || Number(target.split("-nightly.")[1]) > Number(current.split("-nightly.")[1])) &&
    current.split(".").slice(0, 2).join(".") === target.split(".").slice(0, 2).join(".") &&
    current.includes("-beta.") === target.includes("-beta.") &&
    compareReleases(target, current) > 0
  );
}

/** A signed rule can narrow the current official release, never name an executable or download URL. */
export async function managedHostPatch(
  config: ServiceConfig,
  instance: LocalHostInstance,
  key = RELEASE_POLICY_PUBLIC_KEY,
) {
  const { version, hostId } = instance;
  const platform = process.platform;
  if (
    !key ||
    !instance.managed ||
    !patchConsent(config, version) ||
    (platform !== "darwin" && platform !== "linux" && platform !== "win32")
  )
    return null;
  const path = join(serviceDir(config.home), "policy-v1.json");
  const cached = readJson<unknown>(path);
  const previous = cached ? await verifyReleasePolicy(cached, key) : undefined;
  const next = acceptReleasePolicy(
    await verifyReleasePolicy(await fetchJsonBounded(RAMULUS_URLS.releasePolicy, 8_000, RELEASE_POLICY_MAX_BYTES), key),
    previous,
  );
  if (previous?.policy.revision !== next.policy.revision) writeJson(path, next.envelope);
  const channel = isNightlyHost(version) ? "nightly" : version.includes("-beta.") ? "beta" : "stable";
  const { hostPatch } = releaseSettings(next.policy, {
    platform,
    channel,
    version,
    bucket: (createHash("sha256").update(hostId).digest().readUInt32BE() * 100) / 2 ** 32,
  });
  if (!hostPatch || !isForwardPatch(version, hostPatch.version)) return null;
  const scope = hostPatch.scope ?? "desktop";
  if (scope !== "all" && scope !== (config.desktopEntry ? "desktop" : "standalone")) return null;
  const offer =
    channel === "nightly"
      ? await checkNightlyRelease(version, config.desktopEntry ? "desktop-patch" : "standalone-patch")
      : await officialPatch(version, channel, !!config.desktopEntry);
  if (
    offer?.kind !== "download" ||
    offer.version !== hostPatch.version ||
    !hostPatch.sha256.includes(offer.asset.digest) ||
    !patchConsent(config, version) ||
    policyExpiry(next.policy) <= Date.now()
  )
    return null;
  return { asset: offer.asset, expires: policyExpiry(next.policy) };
}

async function officialPatch(version: string, channel: "stable" | "beta", desktop: boolean) {
  const manifest = (await fetchJsonBounded(RAMULUS_URLS.channelsManifest, 8_000, 2 * 1024 ** 2)) as ChannelsManifest;
  if (manifest.channels?.[channel]?.important === true) return null;
  return selectChannelRelease(manifest, version, desktop ? "desktop-host" : "npm");
}

export function samePatch(expected: ReleaseAsset, actual: ReleaseAsset) {
  return (
    actual.version === expected.version &&
    actual.digest === expected.digest &&
    actual.size === expected.size &&
    actual.nightlyDesktopSha === expected.nightlyDesktopSha
  );
}
