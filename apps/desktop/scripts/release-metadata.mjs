import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, open, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";

import {
  buildVersion,
  nativeBuildVersion,
  releaseSummary,
  releaseVersion,
  updateSummary,
} from "../../../scripts/release-version.mjs";

const proposed = process.env.RAMULUS_CANDIDATE_TAG;
const tag = proposed || process.env.GITHUB_REF_NAME || "";
const tagged = process.env.GITHUB_REF_TYPE === "tag";
const distribution = process.env.RAMULUS_DISTRIBUTION || "";
const inputVersion = process.env.RAMULUS_RELEASE_VERSION || "";
const nightly = distribution === "nightly";
const version = nightly
  ? buildVersion(inputVersion)
  : inputVersion
    ? releaseVersion(`v${inputVersion}`)
    : proposed || tagged
      ? releaseVersion(tag)
      : process.env.INPUT_CHANNEL === "beta"
        ? "0.0.0-beta.0"
        : "0.0.0";
if (!nightly && proposed && inputVersion && releaseVersion(proposed) !== version) {
  throw new Error("Release version does not match the preflight candidate tag");
}
const channel = nightly ? "nightly" : version.includes("-beta.") ? "beta" : "stable";
const subject = nightly
  ? releaseSummary(process.env.RAMULUS_RELEASE_SUMMARY || process.env.CANDIDATE_SUMMARY || "")
  : proposed
    ? releaseSummary(process.env.CANDIDATE_SUMMARY)
    : tagged
      ? execFileSync("git", ["for-each-ref", "--format=%(if)%(tag)%(then)%(subject)%(end)", `refs/tags/${tag}`], {
          encoding: "utf8",
        })
          .split(/[\r\n]/, 1)[0]
          .trim()
      : "";
const important = subject.startsWith("[important] ");
const summary = nightly ? subject : updateSummary(subject);

async function walkFiles(root) {
  const files = new Map();
  async function visit(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await visit(path);
      else if (entry.isFile()) {
        if (files.has(entry.name)) throw new Error(`Duplicate package asset ${entry.name}`);
        files.set(entry.name, path);
      }
    }
  }
  await visit(root);
  return files;
}

async function sha512File(path) {
  const hash = createHash("sha512");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("base64");
}

async function writeChecksums(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const included = entries.filter(
    // Build reports and per-architecture updater YAML share names across runners.
    // Only create sidecars for the files actually uploaded by the packaging matrix.
    (entry) => entry.isFile() && /\.(?:dmg|zip|exe|AppImage|deb|rpm|blockmap|tgz|tar\.gz)$/.test(entry.name),
  );
  if (!included.length) throw new Error(`No package assets found in ${directory}`);
  for (const entry of included) {
    const path = join(directory, entry.name);
    const digest = createHash("sha256");
    for await (const chunk of createReadStream(path)) digest.update(chunk);
    await writeFile(`${path}.sha256`, `${digest.digest("hex")}  ${entry.name}\n`);
  }
}

async function normalizeLinuxArtifacts(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const names = entries.filter((entry) => entry.isFile()).map((entry) => entry.name);
  const prefix = `${nightly ? "Ramulus-Nightly" : "Ramulus"}-${version}-linux-`;
  const artifacts = [
    [".AppImage", "x86_64.AppImage"],
    [".deb", "amd64.deb"],
    [".rpm", "x86_64.rpm"],
  ];
  for (const [extension, suffix] of artifacts) {
    const matches = names.filter((name) => name.startsWith(prefix) && name.endsWith(extension));
    if (matches.length !== 1) throw new Error(`Expected one Linux ${extension} artifact in ${directory}`);
    const source = matches[0];
    const target = `${prefix}${suffix}`;
    if (source === target) continue;
    if (names.includes(target)) throw new Error(`Duplicate Linux artifact ${target}`);
    await rename(join(directory, source), join(directory, target));
    const sourceBlockmap = `${source}.blockmap`;
    if (names.includes(sourceBlockmap)) {
      const targetBlockmap = `${target}.blockmap`;
      if (names.includes(targetBlockmap)) throw new Error(`Duplicate Linux artifact ${targetBlockmap}`);
      await rename(join(directory, sourceBlockmap), join(directory, targetBlockmap));
      names.splice(names.indexOf(sourceBlockmap), 1, targetBlockmap);
    }
    names.splice(names.indexOf(source), 1, target);
  }
}

async function verifiedAsset(files, name, immutableBase) {
  const path = files.get(name);
  if (!path) throw new Error(`Missing package asset ${name}`);
  const info = await stat(path);
  if (!info.isFile() || info.size === 0) throw new Error(`Empty package asset ${name}`);
  const sha256 = createHash("sha256");
  for await (const chunk of createReadStream(path)) sha256.update(chunk);
  const sha256Hex = sha256.digest("hex");
  const sidecar = files.get(`${name}.sha256`);
  if (!sidecar || (await readFile(sidecar, "utf8")) !== `${sha256Hex}  ${name}\n`) {
    throw new Error(`Missing or invalid SHA-256 sidecar for ${name}`);
  }
  const url = new URL(encodeURIComponent(name), `${immutableBase.replace(/\/+$/, "")}/`).href;
  return { url, size: info.size, sha512: await sha512File(path) };
}

async function assembleNightly(artifactRoot, outDir, immutableBase) {
  if (!nightly || !/-nightly\.\d+$/.test(version)) throw new Error("Nightly assembly requires a Nightly build version");
  const base = new URL(immutableBase);
  if (
    base.protocol !== "https:" ||
    base.origin !== "https://releases.ramulus.dev" ||
    base.username ||
    base.password ||
    base.search ||
    base.hash ||
    base.pathname !== `/nightly/builds/${version}`
  ) {
    throw new Error("Nightly updater URLs must use the immutable /nightly/builds/<version> HTTPS path");
  }
  const buildSha = process.env.RAMULUS_BUILD_SHA || process.env.GITHUB_SHA || "";
  if (!/^[a-f0-9]{40}$/.test(buildSha)) throw new Error("Nightly assembly requires a full lowercase build SHA");
  const builtAt = process.env.RAMULUS_BUILD_DATE || process.env.BUILT_AT || "";
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(builtAt) || Number.isNaN(Date.parse(builtAt))) {
    throw new Error("Nightly assembly requires built_at as an ISO UTC timestamp");
  }
  const assets = await walkFiles(artifactRoot);
  const prefix = `Ramulus-Nightly-${version}-`;
  const expected = (suffix) => `${prefix}${suffix}`;
  const win = await verifiedAsset(assets, expected("win-x64.exe"), immutableBase);
  const macArm64 = await verifiedAsset(assets, expected("mac-arm64.zip"), immutableBase);
  const macX64 = await verifiedAsset(assets, expected("mac-x64.zip"), immutableBase);
  const linux = await verifiedAsset(assets, expected("linux-x86_64.AppImage"), immutableBase);
  for (const name of [
    expected("mac-arm64.dmg"),
    expected("mac-x64.dmg"),
    expected("win-x64.exe.blockmap"),
    expected("mac-arm64.zip.blockmap"),
    expected("mac-x64.zip.blockmap"),
    expected("linux-amd64.deb"),
    expected("linux-x86_64.rpm"),
    "Ramulus-computer-source.tar.gz",
    ...["darwin-arm64", "darwin-x64", "win32-x64", "linux-arm64-gnu", "linux-x64-gnu"].map(
      (target) => `ramulus-ai-host-${target}-${version}.tgz`,
    ),
    `ramulus-ai-host-linux-arm64-gnu-${version}.tar.gz`,
    `ramulus-ai-host-linux-x64-gnu-${version}.tar.gz`,
  ]) {
    await verifiedAsset(assets, name, immutableBase);
  }
  async function updaterEntry(name, entry) {
    const blockmap = assets.get(`${name}.blockmap`);
    if (blockmap) return { ...entry, blockMapSize: (await stat(blockmap)).size };
    if (name.endsWith(".AppImage")) {
      const path = assets.get(name);
      const { size } = await stat(path);
      const handle = await open(path, "r");
      try {
        const footer = Buffer.alloc(4);
        await handle.read(footer, 0, 4, size - 4);
        const blockMapSize = footer.readUInt32BE();
        if (blockMapSize > 0 && blockMapSize < Math.min(size - 4, 8 * 1024 * 1024)) {
          const blockmapBytes = Buffer.alloc(blockMapSize);
          await handle.read(blockmapBytes, 0, blockMapSize, size - 4 - blockMapSize);
          const blockmapData = JSON.parse(
            inflateRawSync(blockmapBytes, { maxOutputLength: 64 * 1024 * 1024 }).toString(),
          );
          if (!Array.isArray(blockmapData.files)) throw new Error(`Invalid AppImage blockmap in ${name}`);
          return { ...entry, blockMapSize };
        }
      } finally {
        await handle.close();
      }
      throw new Error(`Missing embedded AppImage blockmap in ${name}`);
    }
    return entry;
  }
  const winEntry = await updaterEntry(expected("win-x64.exe"), win);
  const macEntries = await Promise.all([
    updaterEntry(expected("mac-arm64.zip"), macArm64),
    updaterEntry(expected("mac-x64.zip"), macX64),
  ]);
  const linuxEntry = await updaterEntry(expected("linux-x86_64.AppImage"), linux);
  const metadata = (entries) => {
    const [first] = entries;
    return {
      version,
      channel: "nightly",
      appId: "dev.ramulus.desktop.nightly",
      buildSha,
      builtAt,
      files: entries,
      path: first.url,
      sha512: first.sha512,
      releaseDate: builtAt,
      releaseName: `Ramulus Nightly ${version}`,
      ramulusSummary: summary,
      releaseNotes: summary,
    };
  };
  await mkdir(outDir, { recursive: true });
  for (const [name, entries] of [
    ["nightly.yml", [winEntry]],
    ["nightly-mac.yml", macEntries],
    ["nightly-linux.yml", [linuxEntry]],
  ]) {
    await writeFile(join(outDir, name), `${JSON.stringify(metadata(entries), null, 2)}\n`);
  }
}

if (process.argv[2] === "stamp") {
  const githubEnv = process.env.GITHUB_ENV;
  if (!githubEnv) throw new Error("Stamping requires a GitHub Actions build environment");
  const manifest = new URL("../package.json", import.meta.url);
  const pkg = JSON.parse(await readFile(manifest, "utf8"));
  // electron-builder reads package.json directly and cannot resolve pnpm's catalog protocol.
  for (const [group, name] of [
    ["devDependencies", "electron"],
    ["dependencies", "electron-updater"],
  ]) {
    const installed = new URL(`../node_modules/${name}/package.json`, import.meta.url);
    pkg[group][name] = JSON.parse(await readFile(installed, "utf8")).version;
  }
  pkg.version = version;
  pkg.productName = nightly ? "Ramulus Nightly" : "Ramulus";
  const buildSha = process.env.RAMULUS_BUILD_SHA || process.env.GITHUB_SHA || "";
  if (buildSha && !/^[a-f0-9]{40}$/.test(buildSha)) throw new Error("Expected a full lowercase build SHA");
  const suppliedDate = process.env.RAMULUS_BUILD_DATE || process.env.BUILT_AT || "";
  const builtAt = suppliedDate || new Date().toISOString();
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(builtAt) || Number.isNaN(Date.parse(builtAt))) {
    throw new Error("Expected built_at as an ISO UTC timestamp");
  }
  const nativeVersion = nightly ? nativeBuildVersion(version) : version;
  if (nightly) pkg.shortVersionWindows = `${nativeVersion}.0`;
  else delete pkg.shortVersionWindows;
  await writeFile(manifest, `${JSON.stringify(pkg, null, 2)}\n`);
  const actualDistribution = nightly ? "nightly" : channel;
  const envLines = [
    `RELEASE_CHANNEL=${channel}`,
    `RAMULUS_DISTRIBUTION=${actualDistribution}`,
    `RAMULUS_RELEASE_VERSION=${version}`,
    `RAMULUS_NATIVE_BUILD_VERSION=${nativeVersion}`,
    `RAMULUS_BUILD_SHA=${buildSha}`,
    `RAMULUS_BUILD_DATE=${builtAt}`,
    `RAMULUS_RELEASE_SUMMARY=${summary}`,
    `RAMULUS_RELEASE_IMPORTANT=${important}`,
    `VITE_RAMULUS_DISTRIBUTION=${actualDistribution}`,
    `VITE_RAMULUS_RELEASE_VERSION=${version}`,
    `VITE_RAMULUS_BUILD_SHA=${buildSha}`,
    `VITE_RAMULUS_BUILD_DATE=${builtAt}`,
    `VITE_RAMULUS_BUILD_SUMMARY=${summary}`,
  ];
  await writeFile(githubEnv, `${envLines.join("\n")}\n`, { flag: "a" });
} else if (process.argv[2] === "checksums") {
  const [directory] = process.argv.slice(3);
  if (!directory || process.argv.length !== 4) throw new Error("Expected checksums <directory>");
  await writeChecksums(directory);
} else if (process.argv[2] === "normalize-linux") {
  const [directory] = process.argv.slice(3);
  if (!directory || process.argv.length !== 4) throw new Error("Expected normalize-linux <directory>");
  await normalizeLinuxArtifacts(directory);
} else if (process.argv[2] === "assemble-nightly") {
  const [artifactRoot, outDir, immutableBase] = process.argv.slice(3);
  if (!artifactRoot || !outDir || !immutableBase || process.argv.length !== 6) {
    throw new Error("Expected assemble-nightly <artifacts> <output> <immutable-build-url>");
  }
  await assembleNightly(artifactRoot, outDir, immutableBase);
} else if (process.argv[2] === "assemble" && (tagged || process.env.GITHUB_EVENT_NAME === "workflow_dispatch")) {
  const [artifactRoot, outDir] = process.argv.slice(3);
  const releaseName = `${important ? "[important] " : ""}v${version}`;
  const assets = new Set();
  async function describe(platform, arch, extension) {
    const directory = join(artifactRoot, `ramulus-desktop-${platform}-${arch}-${channel}`);
    const names = await readdir(directory);
    const matches = names.filter((name) => name.startsWith(`Ramulus-${version}-`) && name.endsWith(extension));
    if (matches.length !== 1) throw new Error(`Expected one ${extension} in ${directory}`);
    const url = matches[0];
    if ((extension === ".zip" || extension === ".dmg") && !url.endsWith(`-${arch}${extension}`)) {
      throw new Error(`Missing architecture in ${url}`);
    }
    if (!/^[a-z0-9._-]+$/i.test(url) || assets.has(url)) throw new Error(`Invalid or duplicate asset ${url}`);
    assets.add(url);
    const path = join(directory, url);
    const { size } = await stat(path);
    if (size === 0) throw new Error(`Empty release asset ${path}`);
    const hash = createHash("sha512");
    for await (const chunk of createReadStream(path)) hash.update(chunk);
    const file = { url, size, sha512: hash.digest("base64") };
    // Electron-builder appends a compressed blockmap and its length to AppImages.
    if (extension === ".AppImage") {
      const handle = await open(path, "r");
      try {
        const footer = Buffer.alloc(4);
        await handle.read(footer, 0, 4, size - 4);
        const blockMapSize = footer.readUInt32BE();
        if (blockMapSize > 0 && blockMapSize < Math.min(size - 4, 8 * 1024 * 1024)) {
          const blockmap = Buffer.alloc(blockMapSize);
          await handle.read(blockmap, 0, blockMapSize, size - 4 - blockMapSize);
          const map = JSON.parse(inflateRawSync(blockmap, { maxOutputLength: 64 * 1024 * 1024 }).toString());
          if (!Array.isArray(map.files)) throw new Error(`Invalid AppImage blockmap in ${url}`);
          file.blockMapSize = blockMapSize;
        }
      } finally {
        await handle.close();
      }
    }
    return file;
  }

  const win = await describe("win", "x64", ".exe");
  const linux = await describe("linux", "x64", ".AppImage");
  await describe("linux", "x64", ".deb");
  await describe("linux", "x64", ".rpm");
  const arm64 = await describe("mac", "arm64", ".zip");
  const x64 = await describe("mac", "x64", ".zip");
  await Promise.all([describe("mac", "arm64", ".dmg"), describe("mac", "x64", ".dmg")]);
  const releaseDate = new Date().toISOString();
  await mkdir(outDir, { recursive: true });
  const base = channel === "beta" ? "beta" : "latest";
  for (const [suffix, files] of [
    ["", [win]],
    ["-mac", [arm64, x64]],
    ["-linux", [linux]],
  ]) {
    const [first] = files;
    // JSON is valid YAML. Publish one manifest per platform after every matrix job succeeds.
    const metadata = {
      version,
      files,
      path: first.url,
      sha512: first.sha512,
      releaseDate,
      releaseName,
      ramulusSummary: summary,
      releaseNotes: "",
    };
    await writeFile(join(outDir, `${base}${suffix}.yml`), `${JSON.stringify(metadata, null, 2)}\n`);
  }
} else {
  throw new Error(
    "Expected stamp, checksums <directory>, normalize-linux <directory>, assemble-nightly <artifacts> <output> <immutable-build-url>, or assemble <artifacts> <output> in a release build",
  );
}
