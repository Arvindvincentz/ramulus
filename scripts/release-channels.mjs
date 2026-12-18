import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { isTrustedAssetUrl } from "./npm/launcher/assets.mjs";
import { releaseVersion } from "./release-version.mjs";

export const REPOSITORY = "ramulus-ai/ramulus";
export const GITHUB_DOWNLOADS = `https://github.com/${REPOSITORY}/releases/download/`;
export const PUBLIC_NPM_PACKAGES = [
  "ramulus-ai",
  "@ramulus-ai/sdk",
  "@ramulus-ai/relay",
  "@ramulus-ai/plugin-sdk",
  "@ramulus-ai/create-plugin",
];

export const DESKTOP_TARGET_SUFFIXES = [
  ["mac-arm64", "-mac-arm64.dmg"],
  ["mac-x64", "-mac-x64.dmg"],
  ["win-x64", "-win-x64.exe"],
  ["linux-appimage", "-linux-x86_64.AppImage"],
  ["linux-deb", "-linux-amd64.deb"],
  ["linux-rpm", "-linux-x86_64.rpm"],
];

export const HOST_TARGETS = ["darwin-arm64", "darwin-x64", "win32-x64", "linux-x64-gnu", "linux-arm64-gnu"];
export const PORTABLE_TARGETS = ["linux-x64", "linux-arm64"];

export function sha256File(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function makeAsset(name, file, tag, mirrorOrigin = "") {
  const size = statSync(file).size;
  if (size <= 0) throw new Error(`Empty release asset: ${name}`);
  const sha256 = sha256File(file);
  const githubUrl = `${GITHUB_DOWNLOADS}${tag}/${name}`;
  const cleanMirror = mirrorOrigin ? mirrorOrigin.replace(/\/+$/, "") : "";
  return {
    name,
    url: cleanMirror ? `${cleanMirror}/${tag}/${name}` : githubUrl,
    ...(cleanMirror ? { fallbackUrl: githubUrl } : {}),
    size,
    sha256,
  };
}

function walkFiles(dir) {
  const files = new Map();
  if (!existsSync(dir)) return files;
  const visit = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) visit(full);
      else if (entry.isFile()) {
        if (files.has(entry.name)) throw new Error(`Duplicate release asset ${entry.name}`);
        files.set(entry.name, full);
      }
    }
  };
  visit(dir);
  return files;
}

export function validateAssetRecord(asset, label = "asset") {
  if (
    !asset ||
    typeof asset.name !== "string" ||
    !/^[a-zA-Z0-9][\w.-]+$/.test(asset.name) ||
    typeof asset.url !== "string" ||
    !isTrustedAssetUrl(asset.url, asset.name) ||
    typeof asset.sha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(asset.sha256) ||
    !Number.isSafeInteger(asset.size) ||
    asset.size <= 0 ||
    asset.size > 1024 ** 3
  ) {
    throw new Error(`Invalid ${label}: ${asset?.name ?? "unknown"}`);
  }
  if (asset.fallbackUrl !== undefined && !isTrustedAssetUrl(asset.fallbackUrl, asset.name)) {
    throw new Error(`Invalid fallbackUrl for ${label}: ${asset.name}`);
  }
}

function validateComponentAsset(asset, component, name, label) {
  validateAssetRecord(asset, label);
  const path = `/v${component.version}/${name}`;
  if (
    asset.name !== name ||
    !asset.url.endsWith(path) ||
    (asset.fallbackUrl !== undefined && !asset.fallbackUrl.endsWith(path))
  )
    throw new Error(`${label} identity mismatch`);
}

export function validateChannelsManifest(manifest) {
  if (
    !manifest ||
    manifest.schema !== 1 ||
    typeof manifest.channels !== "object" ||
    manifest.channels === null ||
    Array.isArray(manifest.channels)
  ) {
    throw new Error("Invalid channels.json schema");
  }
  for (const channelName of ["stable", "beta"]) {
    const entry = manifest.channels[channelName];
    if (!entry) continue;
    const version = releaseVersion(entry.tag);
    if (entry.version !== version) throw new Error(`Channel ${channelName} version/tag mismatch`);
    if (version.includes("-beta.") !== (channelName === "beta")) throw new Error("Channel/tag mismatch");
    for (const component of [entry.desktop, entry.host, entry.npm, entry.mobile?.android, entry.mobile?.ios]) {
      if (!component) continue;
      const componentVersion = releaseVersion(`v${component.version}`);
      if (
        componentVersion.includes("-beta.") !== (channelName === "beta") ||
        (component.tag !== undefined && component.tag !== `v${componentVersion}`)
      )
        throw new Error("Component channel mismatch");
    }
    if (entry.desktop) {
      if (
        releaseVersion(entry.desktop.tag) !== entry.desktop.version ||
        entry.desktop.version.includes("-beta.") !== (channelName === "beta")
      )
        throw new Error("Invalid Desktop channel");
      if (entry.desktop.updates !== undefined || entry.desktop.buildSha !== undefined) {
        if (!/^[a-f0-9]{40}$/.test(entry.desktop.buildSha)) throw new Error("Invalid Desktop revision");
        for (const [key, suffix] of Object.entries(UPDATE_SUFFIXES)) {
          const asset = entry.desktop.updates?.[key];
          validateAssetRecord(asset, "Desktop update");
          const name = `Ramulus-${entry.desktop.version}-${suffix}`;
          if (
            asset.name !== name ||
            asset.url !== `${GITHUB_DOWNLOADS}${entry.desktop.tag}/${name}` ||
            !/^[A-Za-z0-9+/]{86}==$/.test(asset.sha512)
          )
            throw new Error("Desktop update identity mismatch");
        }
      }
      for (const [key, item] of Object.entries(entry.desktop.installers ?? {})) {
        const suffix = DESKTOP_TARGET_SUFFIXES.find(([target]) => target === key)?.[1];
        if (!suffix) throw new Error(`Unknown Desktop installer ${key}`);
        validateComponentAsset(
          item,
          entry.desktop,
          `Ramulus-${entry.desktop.version}${suffix}`,
          `${channelName}.desktop.installers.${key}`,
        );
      }
      if (entry.desktop.linuxDriverSource) {
        validateComponentAsset(
          entry.desktop.linuxDriverSource,
          entry.desktop,
          "Ramulus-computer-source.tar.gz",
          `${channelName}.desktop.linuxDriverSource`,
        );
      }
    }
    if (entry.host) {
      releaseVersion(entry.host.tag);
      if (!Number.isSafeInteger(entry.host.desktopHostProtocol) || entry.host.desktopHostProtocol < 1) {
        throw new Error(`Invalid desktopHostProtocol in ${channelName}.host`);
      }
      for (const [key, item] of Object.entries(entry.host.targets ?? {})) {
        validateComponentAsset(
          item,
          entry.host,
          `ramulus-ai-host-${key}-${entry.host.version}.tgz`,
          `${channelName}.host.targets.${key}`,
        );
      }
      for (const [key, item] of Object.entries(entry.host.portable ?? {})) {
        validateComponentAsset(
          item,
          entry.host,
          `ramulus-ai-host-${key}-gnu-${entry.host.version}.tar.gz`,
          `${channelName}.host.portable.${key}`,
        );
      }
    }
    if (entry.npm) {
      releaseVersion(`v${entry.npm.version}`);
      for (const [pkg, item] of Object.entries(entry.npm.archives ?? {})) {
        if (!PUBLIC_NPM_PACKAGES.includes(pkg)) throw new Error(`Unexpected npm package ${pkg}`);
        validateAssetRecord(item, `${channelName}.npm.archives.${pkg}`);
      }
    }
    if (entry.mobile?.android?.apk) {
      const android = entry.mobile.android;
      if (android.tag !== `v${android.version}`) throw new Error("Missing Android tag");
      validateComponentAsset(
        android.apk,
        android,
        `Ramulus-${android.version}-android.apk`,
        `${channelName}.mobile.android.apk`,
      );
    }
  }
  return manifest;
}

export const UPDATE_SUFFIXES = {
  "darwin-arm64": "mac-arm64.zip",
  "darwin-x64": "mac-x64.zip",
  "win32-x64": "win-x64.exe",
  "linux-x64-gnu": "linux-x86_64.AppImage",
};

function desktopUpdates(filesMap, version, buildSha) {
  if (!/^[a-f0-9]{40}$/.test(buildSha)) throw new Error("Missing Desktop revision");
  const updates = {};
  for (const [key, suffix] of Object.entries(UPDATE_SUFFIXES)) {
    const name = `Ramulus-${version}-${suffix}`;
    const path = filesMap.get(name);
    if (!path) throw new Error(`Missing updater package ${name}`);
    updates[key] = {
      ...makeAsset(name, path, `v${version}`),
      sha512: createHash("sha512").update(readFileSync(path)).digest("base64"),
    };
  }
  return { buildSha, updates };
}

export function buildChannelsManifest({
  buildSha,
  existing = null,
  version,
  channel,
  scope = "full",
  summary = "",
  important = false,
  releasedAt = new Date().toISOString(),
  signing = { mac: true, win: false },
  desktopHostProtocol = 1,
  filesMap,
  mirrorOrigin = "",
}) {
  const tag = `v${releaseVersion(`v${version}`)}`;
  if (!["stable", "beta"].includes(channel)) throw new Error(`Unknown channel ${channel}`);
  if (channel === "stable" && version.includes("-beta.")) throw new Error("Beta version cannot enter stable channel");
  if (channel === "beta" && !version.includes("-beta.")) throw new Error("Stable version cannot enter beta channel");
  if (!["full", "host-npm"].includes(scope)) throw new Error(`Invalid scope ${scope}`);

  const base =
    existing && existing.schema === 1 && existing.channels
      ? structuredClone(existing)
      : { schema: 1, updatedAt: releasedAt, channels: { stable: null, beta: null } };
  const prev = base.channels[channel] ?? {};

  let desktop = prev.desktop ?? null;
  if (scope === "full") {
    const installers = {};
    for (const [key, suffix] of DESKTOP_TARGET_SUFFIXES) {
      const name = `Ramulus-${version}${suffix}`;
      const path = filesMap.get(name);
      if (!path) throw new Error(`Missing Desktop installer ${name}`);
      installers[key] = makeAsset(name, path, tag, mirrorOrigin);
    }
    const driverSourcePath = filesMap.get("Ramulus-computer-source.tar.gz");
    desktop = {
      version,
      tag,
      desktopHostProtocol,
      ...(buildSha ? desktopUpdates(filesMap, version, buildSha) : {}),
      signing: { mac: Boolean(signing.mac), win: Boolean(signing.win) },
      installers,
      ...(driverSourcePath
        ? { linuxDriverSource: makeAsset("Ramulus-computer-source.tar.gz", driverSourcePath, tag, mirrorOrigin) }
        : {}),
    };
  }

  const hostTargets = {};
  for (const target of HOST_TARGETS) {
    const name = `ramulus-ai-host-${target}-${version}.tgz`;
    const path = filesMap.get(name);
    if (!path) throw new Error(`Missing native Host archive ${name}`);
    hostTargets[target] = makeAsset(name, path, tag, mirrorOrigin);
  }
  const portable = {};
  for (const target of PORTABLE_TARGETS) {
    const name = `ramulus-ai-host-${target}-gnu-${version}.tar.gz`;
    const path = filesMap.get(name);
    if (path) portable[target] = makeAsset(name, path, tag, mirrorOrigin);
  }

  // Only the launcher tarball (`ramulus-ai`) is attached to GitHub Releases so offline
  // `ramulus-ai update --install` and `post-release.yml` can verify its pinned `assets.json`.
  // The 4 pure-JS developer SDKs are packed directly from the immutable tag in `post-release.yml`.
  const npmArchives = {};
  const launcherName = `ramulus-ai-${version}.tgz`;
  const launcherPath = filesMap.get(launcherName);
  if (!launcherPath) throw new Error(`Missing npm package archive ${launcherName}`);
  npmArchives["ramulus-ai"] = makeAsset(launcherName, launcherPath, tag, mirrorOrigin);

  const nextEntry = {
    version,
    tag,
    scope,
    releasedAt,
    releaseUrl: `https://github.com/${REPOSITORY}/releases/tag/${tag}`,
    summary: summary || `Ramulus ${tag}`,
    important: Boolean(important),
    ...(desktop ? { desktop } : {}),
    host: {
      version,
      tag,
      desktopHostProtocol,
      targets: hostTargets,
      ...(Object.keys(portable).length ? { portable } : {}),
    },
    npm: {
      version,
      distTag: channel === "beta" ? "beta" : "latest",
      packages: [...PUBLIC_NPM_PACKAGES],
      archives: npmArchives,
    },
    ...(prev.mobile ? { mobile: prev.mobile } : {}),
  };

  base.updatedAt = releasedAt;
  base.channels[channel] = nextEntry;
  return validateChannelsManifest(base);
}

export function updateMobileChannel({
  existing = null,
  version,
  channel,
  apkPath = "",
  testflightUrl = "",
  appStoreUrl = "",
  releasedAt = new Date().toISOString(),
  mirrorOrigin = "",
}) {
  const tag = `v${releaseVersion(`v${version}`)}`;
  if (!["stable", "beta"].includes(channel)) throw new Error(`Unknown channel ${channel}`);
  const base =
    existing && existing.schema === 1 && existing.channels
      ? structuredClone(existing)
      : { schema: 1, updatedAt: releasedAt, channels: { stable: null, beta: null } };
  const prev = base.channels[channel] ?? {
    version,
    tag,
    scope: "mobile",
    releasedAt,
    releaseUrl: `https://github.com/${REPOSITORY}/releases/tag/${tag}`,
    summary: `Ramulus ${tag}`,
    important: false,
  };
  const mobile = structuredClone(prev.mobile ?? {});
  if (apkPath) {
    const name = `Ramulus-${version}-android.apk`;
    mobile.android = {
      version,
      tag,
      apk: makeAsset(name, resolve(apkPath), tag, mirrorOrigin),
    };
  }
  if (testflightUrl || appStoreUrl) {
    mobile.ios = {
      version,
      ...(testflightUrl
        ? { testflightUrl }
        : mobile.ios?.testflightUrl
          ? { testflightUrl: mobile.ios.testflightUrl }
          : {}),
      ...(appStoreUrl ? { appStoreUrl } : mobile.ios?.appStoreUrl ? { appStoreUrl: mobile.ios.appStoreUrl } : {}),
    };
  }
  base.updatedAt = releasedAt;
  base.channels[channel] = { ...prev, mobile };
  return validateChannelsManifest(base);
}

export function writeSha256Sums(dir, outPath) {
  const files = walkFiles(dir);
  const lines = [];
  for (const name of [...files.keys()].sort()) {
    if (name === "SHA256SUMS" || name.endsWith(".sha256")) continue;
    lines.push(`${sha256File(files.get(name))}  ${name}`);
  }
  writeFileSync(outPath, `${lines.join("\n")}\n`);
  return lines.length;
}

export function refreshChecksums(previous, out, apk) {
  const replacements = [join(out, "channels.json"), ...(apk ? [apk] : [])];
  const sums = new Map();
  for (const line of readFileSync(previous, "utf8").trimEnd().split("\n")) {
    const match = /^([a-f0-9]{64}) {2}([A-Za-z0-9._-]+)$/.exec(line);
    if (!match || sums.has(match[2])) throw new Error("Malformed draft checksums");
    sums.set(match[2], match[1]);
  }
  for (const file of replacements) sums.set(basename(file), sha256File(file));
  writeFileSync(
    join(out, "SHA256SUMS"),
    [...sums.keys()]
      .sort()
      .map((name) => `${sums.get(name)}  ${name}\n`)
      .join(""),
  );
}

async function loadExisting(source) {
  if (!source) return null;
  if (/^https:\/\//.test(source)) {
    const res = await fetch(source, { redirect: "error", signal: AbortSignal.timeout(10000) });
    if (!res.ok) throw new Error(`Cannot load existing release index (HTTP ${res.status})`);
    return validateChannelsManifest(await res.json());
  }
  return validateChannelsManifest(JSON.parse(readFileSync(source, "utf8")));
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      dir: { type: "string" },
      version: { type: "string" },
      channel: { type: "string" },
      scope: { type: "string", default: "full" },
      summary: { type: "string", default: "" },
      important: { type: "boolean", default: false },
      signing: { type: "string", default: '{"mac":true,"win":false}' },
      protocol: { type: "string", default: "1" },
      existing: { type: "string" },
      mirror: { type: "string", default: "" },
      out: { type: "string" },
      apk: { type: "string", default: "" },
      "testflight-url": { type: "string", default: "" },
      "appstore-url": { type: "string", default: "" },
    },
  });
  const [command] = positionals;
  if (command === "assemble") {
    if (!values.dir || !values.version || !values.channel || !values.out) {
      throw new Error("release-channels.mjs assemble --dir <dir> --version <ver> --channel <stable|beta> --out <out>");
    }
    const existing = await loadExisting(values.existing);
    const filesMap = walkFiles(resolve(values.dir));
    const manifest = buildChannelsManifest({
      existing,
      buildSha: process.env.GITHUB_SHA,
      version: values.version,
      channel: values.channel,
      scope: values.scope,
      summary: values.summary,
      important: values.important,
      signing: JSON.parse(values.signing),
      desktopHostProtocol: Number(values.protocol),
      filesMap,
      mirrorOrigin: values.mirror,
    });
    const out = resolve(values.out);
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, "channels.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    const count = writeSha256Sums(resolve(values.dir), join(out, "SHA256SUMS"));
    console.log(
      `Assembled channels.json for v${values.version} (${values.channel}, ${values.scope}, ${count} checksums)`,
    );
  } else if (command === "refresh-checksums") {
    refreshChecksums(values.existing, values.out, values.apk);
  } else if (command === "update-mobile") {
    if (!values.version || !values.channel || !values.out) {
      throw new Error("release-channels.mjs update-mobile --version <ver> --channel <stable|beta> --out <out>");
    }
    const existing = await loadExisting(values.existing);
    if (existing?.channels?.[values.channel]?.tag !== `v${values.version}`)
      throw new Error("Mobile assets must match the draft tag");
    const manifest = updateMobileChannel({
      existing,
      version: values.version,
      channel: values.channel,
      apkPath: values.apk,
      testflightUrl: values["testflight-url"],
      appStoreUrl: values["appstore-url"],
      mirrorOrigin: values.mirror,
    });
    const out = resolve(values.out);
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, "channels.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    console.log(`Updated mobile channel entry for v${values.version} (${values.channel})`);
  } else {
    throw new Error("Expected command: assemble | update-mobile");
  }
}

if (import.meta.main) await main();
