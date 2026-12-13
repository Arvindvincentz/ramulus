import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, open, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";

import { releaseSummary, releaseVersion, updateSummary } from "../../../scripts/release-version.mjs";

const proposed = process.env.RAMULUS_CANDIDATE_TAG;
const tag = proposed || process.env.GITHUB_REF_NAME || "";
const tagged = process.env.GITHUB_REF_TYPE === "tag";
const version =
  proposed || tagged ? releaseVersion(tag) : process.env.INPUT_CHANNEL === "beta" ? "0.0.0-beta.0" : "0.0.0";
const channel = version.includes("-beta.") ? "beta" : "stable";
// Bind the in-app summary before signing, while the release tag is still pending approval.
const subject = proposed
  ? releaseSummary(process.env.CANDIDATE_SUMMARY)
  : tagged
    ? execFileSync("git", ["for-each-ref", "--format=%(if)%(tag)%(then)%(subject)%(end)", `refs/tags/${tag}`], {
        encoding: "utf8",
      })
        .split(/[\r\n]/, 1)[0]
        .trim()
    : "";
const important = subject.startsWith("[important] ");
const summary = updateSummary(subject);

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
  await writeFile(manifest, `${JSON.stringify(pkg, null, 2)}\n`);
  await writeFile(
    githubEnv,
    `RELEASE_CHANNEL=${channel}\nRAMULUS_RELEASE_VERSION=${version}\nVITE_RAMULUS_RELEASE_VERSION=${version}\nRAMULUS_RELEASE_SUMMARY=${summary}\nRAMULUS_RELEASE_IMPORTANT=${important}\n`,
    { flag: "a" },
  );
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
  throw new Error("Expected stamp, or assemble <artifacts> <output> in a release build");
}
