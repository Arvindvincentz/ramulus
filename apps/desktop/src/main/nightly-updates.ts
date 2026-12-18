import { isNightlyReleaseVersion } from "./distribution.ts";

import { type DesktopUpdateTarget, selectDesktopAsset, type UpdateAsset } from "./update-package.ts";
export const NIGHTLY_DESKTOP_APP_ID = "dev.ramulus.desktop.nightly";
export const NIGHTLY_FEED_URL = "https://releases.ramulus.dev/nightly/";

export interface NightlyManifest {
  schema: 1;
  channel: "nightly";
  appId: typeof NIGHTLY_DESKTOP_APP_ID;
  version: string;
  sha: string;
  builtAt: string;
  summary: string;
  regressionRunId: number;
  packagingRunId: number;
  desktopHostProtocol: number;
  assets: UpdateAsset[];
}

const VALID_TARGETS = new Set([
  "darwin-arm64",
  "darwin-x64",
  "win32-x64",
  "linux-x64-gnu",
  "linux-arm64-gnu",
  "android",
  "all",
]);
const VALID_KINDS = new Set<UpdateAsset["kind"]>(["desktop", "host", "android", "metadata"]);
const SAFE_SHA512 = /^[A-Za-z0-9+/]{86}==$/;
const SAFE_SHA256 = /^[a-f0-9]{64}$/;
const FIXED_ASSET_NAMES = new Set([
  "nightly-mac.yml",
  "nightly.yml",
  "nightly-linux.yml",
  "Ramulus-computer-source.tar.gz",
  "THIRD_PARTY_NOTICES.md",
  "LICENSE",
  "provenance.json",
  "ramulus-app-nightly.png",
  "web-assets.json",
  "web.tar",
  "SHA256SUMS",
]);
const DESKTOP_ASSET_SUFFIXES = [
  "mac-arm64.dmg",
  "mac-arm64.zip",
  "mac-x64.dmg",
  "mac-x64.zip",
  "win-x64.exe",
  "linux-x86_64.AppImage",
  "linux-amd64.deb",
  "linux-x86_64.rpm",
  "android.apk",
] as const;
const HOST_ASSET_TARGETS = ["darwin-arm64", "darwin-x64", "win32-x64", "linux-x64-gnu", "linux-arm64-gnu"] as const;

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function requireText(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`Nightly update metadata has an invalid ${name}`);
  return value;
}

function requirePositiveInteger(value: unknown, name: string): number {
  if (!Number.isSafeInteger(value) || Number(value) <= 0) {
    throw new Error(`Nightly update metadata has an invalid ${name}`);
  }
  return Number(value);
}

function parseSha512(value: unknown): string {
  if (typeof value !== "string" || !SAFE_SHA512.test(value) || Buffer.from(value, "base64").length !== 64) {
    throw new Error("Nightly update metadata has an invalid SHA-512 digest");
  }
  return value;
}

function isNightlyAssetName(name: string, version: string): boolean {
  if (FIXED_ASSET_NAMES.has(name)) return true;
  const desktopPrefix = `Ramulus-Nightly-${version}-`;
  for (const suffix of DESKTOP_ASSET_SUFFIXES) {
    const desktopName = `${desktopPrefix}${suffix}`;
    if (name === desktopName) return true;
    if ((suffix.endsWith(".zip") || suffix.endsWith(".exe")) && name === `${desktopName}.blockmap`) return true;
  }
  return HOST_ASSET_TARGETS.some((target) => {
    const hostPrefix = `ramulus-ai-host-${target}-${version}`;
    return name === `${hostPrefix}.tgz` || (target.startsWith("linux-") && name === `${hostPrefix}.tar.gz`);
  });
}

function validateAsset(value: unknown, version: string): UpdateAsset {
  const raw = record(value);
  if (!raw) throw new Error("Nightly update metadata contains an invalid asset");
  const name = requireText(raw.name, "asset name");
  if (!isNightlyAssetName(name, version))
    throw new Error("Nightly update metadata contains an invalid project asset name");
  const urlText = requireText(raw.url, "asset URL");
  let url: URL;
  try {
    url = new URL(urlText);
  } catch {
    throw new Error("Nightly update metadata contains an invalid asset URL");
  }
  const expectedUrl = new URL(`builds/${version}/${name}`, NIGHTLY_FEED_URL).href;
  if (
    url.protocol !== "https:" ||
    url.origin !== new URL(NIGHTLY_FEED_URL).origin ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    urlText !== expectedUrl
  ) {
    throw new Error("Nightly update metadata contains a non-immutable or untrusted asset URL");
  }
  if (!Number.isSafeInteger(raw.size) || Number(raw.size) <= 0) {
    throw new Error("Nightly update metadata contains an invalid asset size");
  }
  if (typeof raw.sha256 !== "string" || !SAFE_SHA256.test(raw.sha256)) {
    throw new Error("Nightly update metadata contains an invalid SHA-256 digest");
  }
  const sha512 = parseSha512(raw.sha512);
  if (raw.signing !== "signed" && raw.signing !== "unsigned" && raw.signing !== "not-applicable") {
    throw new Error("Nightly update metadata contains an invalid signing status");
  }
  if (typeof raw.kind !== "string" || !VALID_KINDS.has(raw.kind as UpdateAsset["kind"])) {
    throw new Error("Nightly update metadata contains an invalid asset kind");
  }
  if (typeof raw.target !== "string" || !VALID_TARGETS.has(raw.target)) {
    throw new Error("Nightly update metadata contains an invalid target");
  }
  return {
    name,
    url: url.href,
    size: Number(raw.size),
    sha256: raw.sha256,
    sha512,
    signing: raw.signing,
    kind: raw.kind as UpdateAsset["kind"],
    target: raw.target,
  };
}

export function parseNightlyManifest(value: unknown): NightlyManifest {
  const raw = record(value);
  if (
    !raw ||
    raw.schema !== 1 ||
    raw.channel !== "nightly" ||
    raw.appId !== NIGHTLY_DESKTOP_APP_ID ||
    typeof raw.version !== "string" ||
    !isNightlyReleaseVersion(raw.version)
  ) {
    throw new Error("Nightly update manifest has an invalid channel, identity, or version");
  }
  const sha = raw.sha;
  const builtAt = requireText(raw.builtAt, "build time");
  const summary = requireText(raw.summary, "summary");
  if (
    typeof sha !== "string" ||
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha) ||
    !builtAt.endsWith("Z") ||
    !Number.isFinite(Date.parse(builtAt)) ||
    /[\r\n]/.test(summary) ||
    !Array.isArray(raw.assets) ||
    raw.assets.length === 0
  ) {
    throw new Error("Nightly update manifest is incomplete or malformed");
  }
  const assets = raw.assets.map((asset) => validateAsset(asset, raw.version as string));
  const uniqueUrls = new Set(assets.map((asset) => asset.url));
  if (uniqueUrls.size !== assets.length) throw new Error("Nightly update manifest contains duplicate asset URLs");
  return {
    schema: 1,
    channel: "nightly",
    appId: NIGHTLY_DESKTOP_APP_ID,
    version: raw.version,
    sha,
    builtAt,
    summary: summary.trim(),
    regressionRunId: requirePositiveInteger(raw.regressionRunId, "regression run ID"),
    packagingRunId: requirePositiveInteger(raw.packagingRunId, "packaging run ID"),
    desktopHostProtocol: requirePositiveInteger(raw.desktopHostProtocol, "Desktop Host protocol"),
    assets,
  };
}

export function validateNightlyUpdateInfo(
  value: unknown,
  manifest: NightlyManifest,
  target: DesktopUpdateTarget,
): UpdateAsset {
  const raw = record(value);
  if (
    !raw ||
    raw.channel !== "nightly" ||
    raw.appId !== NIGHTLY_DESKTOP_APP_ID ||
    raw.version !== manifest.version ||
    raw.buildSha !== manifest.sha ||
    raw.builtAt !== manifest.builtAt ||
    typeof raw.releaseName !== "string" ||
    !raw.releaseName.trim() ||
    typeof raw.ramulusSummary !== "string" ||
    raw.ramulusSummary !== manifest.summary ||
    (raw.target !== undefined && raw.target !== target.target) ||
    !Array.isArray(raw.files) ||
    raw.files.length === 0
  ) {
    throw new Error("Nightly updater metadata has the wrong channel, app identity, architecture, or version");
  }
  const assetsByUrl = new Map(
    manifest.assets.filter((asset) => asset.kind === "desktop").map((asset) => [asset.url, asset]),
  );
  let selected: UpdateAsset | undefined;
  for (const rawFile of raw.files) {
    const file = record(rawFile);
    if (!file || typeof file.url !== "string")
      throw new Error("Nightly updater metadata contains an invalid file entry");
    const asset = assetsByUrl.get(file.url);
    if (
      !asset ||
      (target.platform === "darwin" ? !asset.target.startsWith("darwin-") : asset.target !== target.target) ||
      file.size !== asset.size ||
      file.sha512 !== asset.sha512
    ) {
      throw new Error("Nightly updater metadata does not match the verified manifest assets");
    }
    if (asset.target === target.target && asset.url.toLowerCase().endsWith(target.installerExtension.toLowerCase())) {
      if (selected) throw new Error("Nightly updater metadata contains duplicate compatible packages");
      selected = asset;
    }
  }
  const requiredAsset = selectDesktopAsset(manifest, target);
  if (!selected || selected.url !== requiredAsset.url) {
    throw new Error("Nightly updater metadata is missing the compatible Desktop package");
  }
  return selected;
}

export async function fetchNightlyManifest(
  target: DesktopUpdateTarget,
  fetcher: typeof fetch = fetch,
): Promise<NightlyManifest> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(new Error("Nightly manifest request timed out")), 10_000);
  timeout.unref?.();
  try {
    const response = await fetcher(new URL("manifest.json", NIGHTLY_FEED_URL), {
      cache: "no-store",
      redirect: "error",
      signal: controller.signal,
      headers: { accept: "application/json" },
    });
    if (!response.ok) throw new Error(`Nightly manifest request failed with HTTP ${response.status}`);
    const manifest = parseNightlyManifest(await response.json());
    selectDesktopAsset(manifest, target);
    return manifest;
  } finally {
    clearTimeout(timeout);
  }
}

export function expectedNightlyFeedMetadataUrl(target: DesktopUpdateTarget): URL {
  return new URL(`nightly${target.feedSuffix}.yml`, NIGHTLY_FEED_URL);
}
