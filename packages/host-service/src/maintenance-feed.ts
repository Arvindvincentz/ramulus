import { createHash } from "node:crypto";
import { DESKTOP_HOST_PROTOCOL } from "./index.ts";

const releases = "https://api.github.com/repos/ramulus-ai/ramulus/releases?per_page=100";
const downloads = "https://github.com/ramulus-ai/ramulus/releases/download/";
export const releaseVersionPattern =
  /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})(?:-beta\.(0|[1-9]\d{0,8}))?$/;

export interface ReleaseAsset {
  version: string;
  url: string;
  size: number;
  digest: string;
}

export class ReleaseError extends Error {
  readonly reason: "integrity" | "download";
  constructor(reason: "integrity" | "download") {
    super(reason);
    this.reason = reason;
  }
}

export function compareReleases(a: string, b: string) {
  const parts = (v: string) => {
    const match = releaseVersionPattern.exec(v);
    if (!match) throw new ReleaseError("integrity");
    return [Number(match[1]), Number(match[2]), Number(match[3]), match[4] ? Number(match[4]) : Infinity];
  };
  const right = parts(b);
  for (const [i, n] of parts(a).entries()) if (n !== right[i]) return n - (right[i] ?? 0);
  return 0;
}

let name: string | undefined;
export function standaloneName() {
  if (name) return name;
  const header =
    process.platform === "linux"
      ? (process.report.getReport() as { header: { glibcVersionRuntime?: string } }).header
      : null;
  const suffix = header ? (header.glibcVersionRuntime ? "-gnu" : "-musl") : "";
  name = `@ramulus-ai/host-${process.platform}-${process.arch}${suffix}`;
  return name;
}

type Release = {
  tag_name?: string;
  draft?: boolean;
  prerelease?: boolean;
  immutable?: boolean;
  assets?: { name: string; size: number; digest: string; browser_download_url: string }[];
};

type ReleaseSource = "npm" | "desktop" | "desktop-host";
type Update = { kind: "desktop"; version: string } | { kind: "download"; version: string; asset: ReleaseAsset };

function archiveName(version: string) {
  return `${standaloneName().replace("@ramulus-ai/", "ramulus-ai-")}-${version}.tgz`;
}

function desktopChecksum(file: string) {
  return `${file}.desktop-v${DESKTOP_HOST_PROTOCOL}.sha256`;
}

/** Desktop Host releases require an explicit, immutable, per-platform compatibility declaration.
 * An unmarked npm release is never an offer to replace the Desktop-managed Host. */
export function selectRelease(feed: Release[], current: string, source: ReleaseSource): Update | null {
  const prefix = source === "desktop" ? "v" : "npm-v";
  const newer = feed
    .flatMap((entry) => {
      if (
        entry?.immutable !== true ||
        entry.draft !== false ||
        typeof entry.tag_name !== "string" ||
        !entry.tag_name.startsWith(prefix)
      )
        return [];
      const version = entry.tag_name.slice(prefix.length);
      if (!releaseVersionPattern.test(version) || compareReleases(version, current) <= 0) return [];
      if (entry.prerelease !== version.includes("-beta.") || (!current.includes("-beta.") && entry.prerelease))
        return [];
      if (
        source === "desktop-host" &&
        !entry.assets?.some((item) => item?.name === desktopChecksum(archiveName(version)))
      )
        return [];
      return [{ entry, version }];
    })
    .sort((a, b) => compareReleases(b.version, a.version))[0];
  if (!newer) return source === "desktop-host" ? selectRelease(feed, current, "desktop") : null;
  const { entry, version } = newer;
  if (source === "desktop") return { kind: "desktop" as const, version };
  const file = archiveName(version);
  const matches = entry.assets?.filter((item) => item?.name === file);
  const asset = matches?.length === 1 ? matches[0] : null;
  const url = `${downloads}npm-v${version}/${file}`;
  if (
    !asset ||
    asset.browser_download_url !== url ||
    !/^sha256:[a-f0-9]{64}$/.test(asset.digest) ||
    !Number.isSafeInteger(asset.size) ||
    asset.size <= 0 ||
    asset.size > 1024 ** 3
  )
    throw new ReleaseError("integrity");
  if (source === "desktop-host") {
    // The checksum is deterministic. Verify its bytes using the feed digest without another request.
    const markers = entry.assets?.filter((item) => item?.name === desktopChecksum(file));
    const marker = markers?.length === 1 ? markers[0] : null;
    const checksum = `${asset.digest.slice(7)}  ${file}\n`;
    if (
      !marker ||
      marker.browser_download_url !== desktopChecksum(url) ||
      marker.size !== Buffer.byteLength(checksum) ||
      marker.digest !== `sha256:${createHash("sha256").update(checksum).digest("hex")}`
    )
      throw new ReleaseError("integrity");
  }
  return {
    kind: "download" as const,
    version,
    asset: { version, url, size: asset.size, digest: asset.digest.slice(7) },
  };
}

export async function checkRelease(current: string, source: ReleaseSource) {
  const response = await fetch(releases, { signal: AbortSignal.timeout(15_000), redirect: "error" });
  if (!response.ok || !response.body) throw new ReleaseError("download");
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > 8 * 1024 ** 2) throw new ReleaseError("integrity");
    parts.push(chunk);
  }
  const feed = JSON.parse(Buffer.concat(parts).toString("utf8"));
  if (!Array.isArray(feed) || feed.length > 100) throw new ReleaseError("integrity");
  return selectRelease(feed, current, source);
}
