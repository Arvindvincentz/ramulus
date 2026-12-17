// Shared by the assembler, the publisher and the read-only download Worker.
export const nightlyOrigin = "https://releases.ramulus.dev/nightly/";
export const nightlyAppId = "dev.ramulus.desktop.nightly";
export const indexKey = "nightly/index.json";
export const hostTargets = ["darwin-arm64", "darwin-x64", "win32-x64", "linux-x64-gnu", "linux-arm64-gnu"];
export const feeds = {
  "nightly-mac.yml": ["mac-arm64.zip", "mac-x64.zip"],
  "nightly.yml": ["win-x64.exe"],
  "nightly-linux.yml": ["linux-x86_64.AppImage"],
};
const desktop = {
  "mac-arm64.dmg": "darwin-arm64",
  "mac-arm64.zip": "darwin-arm64",
  "mac-x64.dmg": "darwin-x64",
  "mac-x64.zip": "darwin-x64",
  "win-x64.exe": "win32-x64",
  "linux-x86_64.AppImage": "linux-x64-gnu",
  "linux-amd64.deb": "linux-x64-gnu",
  "linux-x86_64.rpm": "linux-x64-gnu",
};
const versionPattern = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})-nightly\.([1-9]\d{0,8})$/;
const digest = /^[a-f0-9]{64}$/;
const commit = /^[a-f0-9]{40}$/;
const time = (v) => typeof v === "string" && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;
const positive = (v) => Number.isSafeInteger(v) && v > 0;

export function nightlyParts(version) {
  const parts = typeof version === "string" && versionPattern.exec(version);
  if (!parts) throw new Error("Invalid Nightly version");
  return parts.slice(1).map(Number);
}

export function buildKey(version, file) {
  nightlyParts(version);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,239}$/.test(file)) throw new Error("Invalid Nightly filename");
  return `nightly/builds/${version}/${file}`;
}

export function assetUrl(version, file) {
  return new URL(`/${buildKey(version, file)}`, nightlyOrigin).href;
}

// Derive the allowlist from the approved targets. A partial group is never a release.
export function expectedAssets({ version, signing, standalone, android, hostedWeb }) {
  nightlyParts(version);
  const files = new Map();
  const add = (name, kind = "metadata", target = "all", signed = "not-applicable") => {
    files.set(name, { name, kind, target, signing: signed });
  };
  for (const [suffix, target] of Object.entries(desktop)) {
    const name = `Ramulus-Nightly-${version}-${suffix}`;
    const signed = target.startsWith("darwin") ? signing.mac : target === "win32-x64" ? signing.win : null;
    add(name, "desktop", target, signed === null ? "not-applicable" : signed ? "signed" : "unsigned");
    if (/\.(zip|exe)$/.test(suffix)) add(`${name}.blockmap`, "metadata", target);
  }
  if (hostedWeb === true) {
    add("web-assets.json");
    add("web.tar");
  }
  if (standalone) {
    for (const target of hostTargets) {
      const prefix = `ramulus-ai-host-${target}-${version}`;
      add(`${prefix}.tgz`, "host", target);
      if (target.startsWith("linux-")) add(`${prefix}.tar.gz`, "host", target);
    }
  }
  if (android)
    add(`Ramulus-Nightly-${version}-android.apk`, "android", "android", signing.android ? "signed" : "unsigned");
  for (const file of [
    ...Object.keys(feeds),
    "Ramulus-computer-source.tar.gz",
    "THIRD_PARTY_NOTICES.md",
    "LICENSE",
    "provenance.json",
    "ramulus-app-nightly.png",
    "SHA256SUMS",
  ])
    add(file);
  return files;
}

export function validateManifest(manifest, { rehearsal = false } = {}) {
  const { version, sha, assets, signing, standalone, android } = manifest;
  if (
    manifest.schema !== 1 ||
    (manifest.hostedWeb !== undefined && manifest.hostedWeb !== true) ||
    manifest.channel !== "nightly" ||
    manifest.appId !== nightlyAppId ||
    typeof sha !== "string" ||
    !commit.test(sha) ||
    !time(manifest.builtAt) ||
    !positive(manifest.regressionRunId) ||
    !positive(manifest.regressionAttempt) ||
    !positive(manifest.packagingRunId) ||
    !positive(manifest.packagingAttempt) ||
    !positive(manifest.desktopHostProtocol) ||
    typeof manifest.summary !== "string" ||
    !manifest.summary.trim() ||
    /[\p{Cc}\p{Zl}\p{Zp}]/u.test(manifest.summary) ||
    manifest.summary.length > 160 ||
    typeof standalone !== "boolean" ||
    typeof android !== "boolean" ||
    typeof signing?.mac !== "boolean" ||
    typeof signing.win !== "boolean" ||
    typeof signing.android !== "boolean" ||
    (!rehearsal && (!signing.mac || (android && !signing.android))) ||
    !Array.isArray(assets)
  ) {
    throw new Error("Invalid or unsigned Nightly manifest");
  }
  const expected = expectedAssets(manifest);
  for (const file of assets) {
    const spec = expected.get(file.name);
    if (
      !spec ||
      file.kind !== spec.kind ||
      file.target !== spec.target ||
      file.signing !== spec.signing ||
      file.url !== assetUrl(version, file.name) ||
      !positive(file.size) ||
      file.size > 2 ** 32 ||
      typeof file.sha256 !== "string" ||
      !digest.test(file.sha256) ||
      typeof file.sha512 !== "string" ||
      !/^[A-Za-z0-9+/]{86}==$/.test(file.sha512)
    )
      throw new Error(`Invalid Nightly file: ${file.name}`);
    expected.delete(file.name);
  }
  if (expected.size) throw new Error(`Incomplete Nightly: ${[...expected.keys()].join(", ")}`);
  return manifest;
}

export function validateFeed(manifest, name, feed) {
  const required = feeds[name];
  if (
    !Object.hasOwn(feeds, name) ||
    feed.version !== manifest.version ||
    feed.buildSha !== manifest.sha ||
    feed.builtAt !== manifest.builtAt ||
    feed.ramulusSummary !== manifest.summary ||
    feed.releaseName !== `Ramulus Nightly ${manifest.version}` ||
    feed.channel !== "nightly" ||
    feed.appId !== nightlyAppId ||
    !Array.isArray(feed.files) ||
    feed.files.length !== required.length ||
    feed.path !== feed.files[0]?.url ||
    feed.sha512 !== feed.files[0]?.sha512
  ) {
    throw new Error(`Invalid Nightly updater metadata: ${name}`);
  }
  for (const suffix of required) {
    const asset = manifest.assets.find((a) => a.name === `Ramulus-Nightly-${manifest.version}-${suffix}`);
    const file = feed.files.find((entry) => entry.url === asset?.url);
    if (!asset || !file || file.size !== asset.size || file.sha512 !== asset.sha512)
      throw new Error(`Invalid Nightly update: ${suffix}`);
  }
}

export function validateIndex(index) {
  if (
    index?.schema !== 1 ||
    !Number.isSafeInteger(index.sequence) ||
    index.sequence < 0 ||
    !Array.isArray(index.history) ||
    !Array.isArray(index.pending) ||
    !Array.isArray(index.garbage)
  )
    throw new Error("Invalid Nightly index");
  const seen = new Set();
  for (const entry of [...index.history, ...index.pending, ...index.garbage]) {
    const sequence = nightlyParts(entry.version)[3];
    if (sequence > index.sequence || seen.has(sequence) || !time(entry.at) || !commit.test(entry.sha))
      throw new Error("Inconsistent Nightly index");
    seen.add(sequence);
  }
  for (const entry of index.history) if (!digest.test(entry.digest)) throw new Error("Missing manifest hash");
  if (index.highWater) {
    if (!commit.test(index.highWater.sha) || nightlyParts(index.highWater.version)[3] > index.sequence)
      throw new Error("Invalid Nightly publication history");
  } else if (index.history.length) throw new Error("Missing Nightly publication history");
  return index;
}
