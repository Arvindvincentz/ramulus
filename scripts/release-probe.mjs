import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  DESKTOP_TARGET_SUFFIXES,
  GITHUB_DOWNLOADS,
  HOST_TARGETS,
  PORTABLE_TARGETS,
  UPDATE_SUFFIXES,
  validateChannelsManifest,
} from "./release-channels.mjs";
import { compatibilityFiles } from "./release-desktop-compat.mjs";
import { probeReader } from "./release-probe-read.mjs";
import { releaseVersion } from "./release-version.mjs";

const origin = "https://releases.ramulus.dev";
export function verifyFeed(desktop, suffix, feed) {
  const prefix = suffix === "-mac" ? "darwin-" : suffix === "-linux" ? "linux-" : "win32-";
  const required = Object.entries(UPDATE_SUFFIXES).filter(([target]) => target.startsWith(prefix));
  if (feed.version !== desktop.version || !Array.isArray(feed.files) || feed.files.length !== required.length)
    throw new Error("Wrong Desktop feed");
  return required.map(([key, extension]) => {
    const name = `Ramulus-${desktop.version}-${extension}`;
    const file = feed.files.find((item) => item.url === name);
    const asset = desktop.updates?.[key];
    if (
      !file ||
      !Number.isSafeInteger(file.size) ||
      file.size <= 0 ||
      !/^[A-Za-z0-9+/]{86}==$/.test(file.sha512) ||
      (asset && (asset.sha512 !== file.sha512 || asset.size !== file.size))
    )
      throw new Error(`Unverified update ${name}`);
    return { name, size: file.size, url: `${GITHUB_DOWNLOADS}${desktop.tag}/${name}` };
  });
}

export async function probeRelease(channel, expected, request = fetch, wait = delay) {
  const get = probeReader(request, wait);
  const read = async (url, options) => {
    const response = await get(url, options);
    if (!response.ok) throw new Error(`Release probe failed (${response.status}) for ${url}`);
    return response;
  };
  async function checksums(tag) {
    const response = await read(`${GITHUB_DOWNLOADS}${tag}/SHA256SUMS`);
    const sums = new Map();
    for (const line of (await response.text()).trimEnd().split("\n")) {
      const match = /^([a-f0-9]{64}) {2}([\w.-]+)$/.exec(line);
      if (!match || sums.has(match[2])) throw new Error(`Malformed SHA256SUMS for ${tag}`);
      sums.set(match[2], match[1]);
    }
    return sums;
  }
  const index = await read(`${origin}/channels.json?verify=${Date.now()}`, { redirect: "error" });
  const entry = validateChannelsManifest(await index.json()).channels[channel];
  if (!entry || (expected && entry.tag !== expected)) throw new Error("Unexpected published tag");
  const desktop = entry.desktop;
  const targets = { ...desktop?.installers };
  for (const [key, file] of Object.entries(entry.host?.targets ?? {})) targets[`host-${key}`] = file;
  for (const [key, file] of Object.entries(entry.host?.portable ?? {})) targets[`portable-${key}`] = file;
  if (entry.mobile?.android?.apk) targets["android-apk"] = entry.mobile.android.apk;
  if (desktop?.linuxDriverSource) targets["linux-driver-source"] = desktop.linuxDriverSource;
  if (
    !desktop ||
    DESKTOP_TARGET_SUFFIXES.some(([key]) => !desktop.installers?.[key]) ||
    HOST_TARGETS.some((key) => !entry.host?.targets?.[key]) ||
    PORTABLE_TARGETS.some((key) => !entry.host?.portable?.[key])
  )
    throw new Error("Incomplete release");
  const sums = await checksums(desktop.tag);
  const patch = entry.tag === desktop.tag ? sums : await checksums(entry.tag);
  for (const file of [...Object.values(entry.host.targets), ...Object.values(entry.host.portable)]) {
    if (patch.get(file.name) !== file.sha256) throw new Error(`Host digest mismatch ${file.name}`);
  }
  const android = entry.mobile?.android;
  if (android?.apk) {
    const mobile = android.tag === entry.tag ? patch : await checksums(android.tag);
    if (mobile.get(android.apk.name) !== android.apk.sha256) throw new Error("Android digest mismatch");
  }
  if (entry.scope === "host-npm") {
    for (const name of compatibilityFiles(desktop, channel))
      if (!sums.has(name) || patch.get(name) !== sums.get(name)) throw new Error(`Missing compatibility asset ${name}`);
  }
  for (const [target, file] of Object.entries(targets)) {
    const path = `${origin}/download/${channel}/${target}`;
    const redirect = await get(path, { redirect: "manual" }, 15_000);
    await redirect.body?.cancel();
    if (redirect.status !== 302 || redirect.headers.get("location") !== file.url)
      throw new Error(`Wrong release redirect for ${target}`);
    const checksum = await read(`${path}.sha256`, { redirect: "error" });
    if ((await checksum.text()).trim() !== `${file.sha256}  ${file.name}`)
      throw new Error(`Wrong checksum for ${target}`);
  }
  const assets = new Map(Object.values(targets).map((file) => [file.url, file]));
  for (const suffix of ["", "-linux", "-mac"]) {
    const name = `${channel === "beta" ? "beta" : "latest"}${suffix}.yml`;
    const bytes = await (await read(`${GITHUB_DOWNLOADS}${desktop.tag}/${name}`)).arrayBuffer();
    if (createHash("sha256").update(new Uint8Array(bytes)).digest("hex") !== sums.get(name))
      throw new Error(`Feed digest mismatch ${name}`);
    for (const file of verifyFeed(desktop, suffix, JSON.parse(new TextDecoder().decode(bytes))))
      assets.set(file.url, file);
  }
  if (desktop.linuxDriverSource && sums.get(desktop.linuxDriverSource.name) !== desktop.linuxDriverSource.sha256)
    throw new Error("Linux driver source digest mismatch");
  for (const file of [...Object.values(desktop.installers), ...Object.values(desktop.updates ?? {})])
    if (sums.get(file.name) !== file.sha256) throw new Error(`Installer digest mismatch ${file.name}`);
  for (const file of assets.values()) {
    const response = await read(file.url, { headers: { Range: "bytes=0-0" } });
    if (
      response.status !== 206 ||
      response.headers.get("content-range") !== `bytes 0-0/${file.size}` ||
      (await response.arrayBuffer()).byteLength !== 1
    )
      throw new Error(`Range failed for ${file.name}`);
  }
  console.log(`Verified ${entry.tag} with ${assets.size} assets and three Desktop feeds`);
}
if (import.meta.main) {
  const tag = process.argv[2];
  await probeRelease(releaseVersion(tag).includes("-beta.") ? "beta" : "stable", tag);
}
