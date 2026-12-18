import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { REPOSITORY, sha256File, UPDATE_SUFFIXES, validateChannelsManifest } from "./release-channels.mjs";

// Older GitHubProvider clients resolve relative file names under the newest tag.
// Copy updater assets and the matching driver source without rebuilding the previous Desktop.
export function compatibilityFiles(desktop, channel) {
  const { version, tag } = desktop;
  if (
    tag !== `v${version}` ||
    !/^\d+\.\d+\.\d+(?:-beta\.\d+)?$/.test(version) ||
    version.includes("-beta.") !== (channel === "beta")
  )
    throw new Error("Unexpected Desktop version");
  const feed = channel === "beta" ? "beta" : "latest";
  const names = ["", "-linux", "-mac"].map((suffix) => `${feed}${suffix}.yml`);
  // The AppImage must travel with the corresponding Linux driver source.
  names.push("Ramulus-computer-source.tar.gz");
  for (const suffix of Object.values(UPDATE_SUFFIXES)) {
    const name = `Ramulus-${version}-${suffix}`;
    names.push(name);
    if (!suffix.endsWith("AppImage")) names.push(`${name}.blockmap`);
  }
  return names;
}

if (import.meta.main) {
  const [input, channel, dir] = process.argv.slice(2);
  const desktop = validateChannelsManifest(JSON.parse(readFileSync(input, "utf8"))).channels[channel]?.desktop;
  if (!desktop) throw new Error("A full Desktop release is required before a Host patch");
  const names = compatibilityFiles(desktop, channel);
  const gh = (...args) => execFileSync("gh", args, { encoding: "utf8", timeout: 600000 });
  const release = JSON.parse(gh("api", `repos/${REPOSITORY}/releases/tags/${desktop.tag}`));
  if (
    !release.immutable ||
    release.draft ||
    release.tag_name !== desktop.tag ||
    release.prerelease !== (channel === "beta")
  )
    throw new Error("Invalid compatibility release");
  gh(
    "release",
    "download",
    desktop.tag,
    "--repo",
    REPOSITORY,
    "--dir",
    dir,
    ...names.flatMap((name) => ["--pattern", name]),
  );
  for (const name of names) {
    const digest = release.assets.find((asset) => asset.name === name)?.digest;
    if (digest !== `sha256:${sha256File(join(dir, name))}`) throw new Error(`Unexpected compatibility file ${name}`);
  }
}
