import { createHash } from "node:crypto";
import { createReadStream, lstatSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { isPublishable } from "./release-signing.mjs";
import { releaseVersion, updateSummary } from "./release-version.mjs";

const json = (path) => JSON.parse(readFileSync(path, "utf8"));
export const hash = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");

async function describe(path) {
  const name = basename(path);
  const stat = lstatSync(path);
  if (!stat.isFile() || !stat.size || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name))
    throw new Error(`Invalid release file ${name}`);
  const digest = createHash("sha256");
  const updater = createHash("sha512");
  for await (const chunk of createReadStream(path)) {
    digest.update(chunk);
    updater.update(chunk);
  }
  return { name, size: stat.size, sha256: digest.digest("hex"), sha512: updater.digest("base64") };
}

export function checkManifests(files, read, { tag, channel, summary }) {
  const version = releaseVersion(tag);
  const prefix = channel === "beta" ? "beta" : "latest";
  for (const [suffix, extensions] of [
    ["", [/-win-x64\.exe$/]],
    ["-mac", [/-mac-arm64\.zip$/, /-mac-x64\.zip$/]],
    ["-linux", [/-linux-(x64|x86_64)\.AppImage$/]],
  ]) {
    const data = read(`${prefix}${suffix}.yml`);
    const important = summary.startsWith("[important] ");
    if (
      data.version !== version ||
      data.ramulusSummary !== updateSummary(summary) ||
      data.releaseName !== `${important ? "[important] " : ""}${tag}` ||
      data.files.length !== extensions.length ||
      data.path !== data.files[0].url ||
      data.sha512 !== data.files[0].sha512
    )
      throw new Error("Unexpected update metadata");
    for (const ext of extensions) {
      const entries = data.files.filter((f) => ext.test(f.url));
      const [entry] = entries;
      const file = files.find((f) => f.name === entry?.url);
      if (
        entries.length !== 1 ||
        !file ||
        !file.name.startsWith(`Ramulus-${version}-`) ||
        file.sha512 !== entry.sha512 ||
        file.size !== entry.size
      )
        throw new Error(`Invalid updater entry for ${ext}`);
    }
  }
}

// Pin all inputs, including the generated update manifests and notes, before approval.
export async function seal(root, directory, info, notes) {
  if (releaseVersion(info.tag).includes("-beta.") !== (info.channel === "beta")) throw new Error("Wrong channel");
  const names = new Set();
  const files = [];
  const add = async (path) => {
    const file = await describe(join(root, path));
    if (names.has(file.name)) throw new Error(`Duplicate asset ${file.name}`);
    names.add(file.name);
    files.push({ path, ...file });
  };
  const version = releaseVersion(info.tag);
  // electron-builder uses Debian's amd64 and RPM/AppImage's x86_64 architecture names.
  for (const [platform, suffixes] of [
    ["mac-arm64", ["mac-arm64.zip", "mac-arm64.dmg"]],
    ["mac-x64", ["mac-x64.zip", "mac-x64.dmg"]],
    ["win-x64", ["win-x64.exe"]],
    ["linux-x64", ["linux-amd64.deb", "linux-x86_64.rpm", "linux-x86_64.AppImage"]],
  ]) {
    const dir = `ramulus-desktop-${platform}-${info.channel}`;
    const installers = suffixes.map((suffix) => `Ramulus-${version}-${suffix}`);
    const expected = new Set(installers);
    if (platform === "linux-x64") expected.add("Ramulus-computer-source.tar.gz");
    const blockmaps = new Set(installers.map((name) => `${name}.blockmap`));
    for (const name of readdirSync(join(root, dir)).sort()) {
      if (!expected.delete(name) && !blockmaps.has(name)) throw new Error(`Unexpected installer ${name}`);
      await add(`${dir}/${name}`);
    }
    if (expected.size) throw new Error(`Missing files in ${dir}: ${[...expected].join(", ")}`);
  }
  for (const name of ["Ramulus-web.tar.gz", "ramulus-release.json"]) await add(`ramulus-web/${name}`);
  const manifests = readdirSync(directory).sort();
  if (manifests.length !== 3) throw new Error("Unexpected manifest count");
  for (const name of manifests) {
    const file = await describe(join(directory, name));
    files.push({ path: `ramulus-manifests/${name}`, ...file });
  }
  checkManifests(files, (name) => json(join(directory, name)), info);
  writeFileSync(join(directory, "candidate.json"), `${JSON.stringify({ ...info, notes, files }, null, 2)}\n`);
  const digest = hash(join(directory, "candidate.json"));
  const sums = files.map((f) => `${f.sha256}  ${f.path}`);
  writeFileSync(join(directory, "SHA256SUMS"), [...sums, `${digest}  ramulus-manifests/candidate.json`, ""].join("\n"));
  return digest;
}

export async function openCandidate(root, expected) {
  const path = join(root, "ramulus-manifests", "candidate.json");
  if (hash(path) !== expected.digest) throw new Error("Candidate digest mismatch");
  const info = json(path);
  for (const key of ["revision", "tag", "channel", "runId"]) {
    if (info[key] !== expected[key]) throw new Error(`Wrong candidate ${key}`);
  }
  if (!isPublishable(info)) throw new Error("Rehearsal artifacts or candidates without Mac signing cannot be promoted");
  for (const file of info.files) {
    if (
      !/^ramulus-[a-z0-9-]+\/[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(file.path) ||
      basename(file.path) !== file.name ||
      (await describe(join(root, file.path))).sha256 !== file.sha256
    )
      throw new Error(`Changed candidate file ${file.name}`);
  }
  checkManifests(info.files, (name) => json(join(root, "ramulus-manifests", name)), info);
  return info;
}

export async function checkDownloads(dir, digest) {
  const path = join(dir, "candidate.json");
  if (hash(path) !== digest) throw new Error("Published candidate mismatch");
  const info = json(path);
  const files = [];
  for (const item of info.files) {
    const file = await describe(join(dir, item.name));
    if (file.sha256 !== item.sha256 || file.size !== item.size) throw new Error(`Bad download ${item.name}`);
    files.push(file);
  }
  checkManifests(files, (name) => json(join(dir, name)), info);
  return info;
}
