import { isSafeDesktopBuildSha, isSafeDesktopUpdateDigest } from "./update-install.ts";
import type { DesktopUpdateTarget, UpdateAsset } from "./update-package.ts";

type Channel = "stable" | "beta";

const repo = "ramulus-ai/ramulus";
export const releaseBase = (version: string) => `https://github.com/${repo}/releases/download/v${version}/`;
const versionPattern = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})(?:-beta\.(0|[1-9]\d{0,8}))?$/;
const suffixes: Record<string, string> = {
  "darwin-arm64": "mac-arm64.zip",
  "darwin-x64": "mac-x64.zip",
  "win32-x64": "win-x64.exe",
  "linux-x64-gnu": "linux-x86_64.AppImage",
};
export type OfficialManifest = {
  channel: Channel;
  version: string;
  sha: string;
  summary: string;
  assets: UpdateAsset[];
};

type DesktopRelease = {
  version: string;
  tag: string;
  signing: { mac: boolean; win: boolean };
  buildSha?: string;
  updates?: Record<string, Pick<UpdateAsset, "name" | "url" | "size" | "sha256" | "sha512">>;
};

export function compareOfficialVersions(left: string, right: string) {
  const a = versionPattern.exec(left),
    b = versionPattern.exec(right);
  if (!a || !b) throw new Error("Invalid Desktop version");
  for (let i = 1; i <= 4; i++) {
    if (a[i] !== b[i]) return Math.sign(Number(a[i] ?? Infinity) - Number(b[i] ?? Infinity));
  }
  return 0;
}

export function chooseDesktop(
  index: { schema: number; channels: Partial<Record<Channel, { desktop?: DesktopRelease }>> },
  policy: Channel,
) {
  if (index?.schema !== 1 || !index.channels) throw new Error("Invalid release index");
  let selected: { channel: Channel; desktop: DesktopRelease } | undefined;
  for (const channel of ["stable", "beta"] as const) {
    if (channel === "beta" && policy !== "beta") continue;
    const desktop = index.channels[channel]?.desktop;
    if (!desktop) continue;
    if (
      typeof desktop.version !== "string" ||
      !versionPattern.test(desktop.version) ||
      desktop.tag !== `v${desktop.version}` ||
      desktop.version.includes("-beta.") !== (channel === "beta")
    )
      throw new Error("Invalid Desktop channel");
    if (!selected || compareOfficialVersions(desktop.version, selected.desktop.version) > 0)
      selected = { channel, desktop };
  }
  return selected;
}

export async function fetchOfficialManifest(
  target: DesktopUpdateTarget,
  policy: Channel,
  current: string,
  request: typeof fetch = fetch,
): Promise<OfficialManifest | null> {
  const signal = AbortSignal.timeout(12000);
  async function json(url: string, redirect: RequestRedirect = "error") {
    const res = await request(url, { cache: "no-store", credentials: "omit", redirect, signal });
    if (!res.ok) throw new Error(`Release metadata HTTP ${res.status}`);
    return res.json();
  }
  const selected = chooseDesktop(await json("https://releases.ramulus.dev/channels.json"), policy);
  if (!selected || compareOfficialVersions(current, selected.desktop.version) >= 0) return null;
  const { channel, desktop } = selected;
  const { version, tag, signing } = desktop;
  const name = `Ramulus-${version}-${suffixes[target.target]}`;
  const url = releaseBase(version) + name;
  let sha = desktop.buildSha;
  let asset = desktop.updates?.[target.target];
  // First unified releases predate per-platform updater digests in channels.json.
  if (desktop.updates === undefined && sha === undefined) {
    const release = await json(`https://api.github.com/repos/${repo}/releases/tags/${tag}`);
    if (
      release.immutable !== true ||
      release.draft !== false ||
      release.tag_name !== tag ||
      release.prerelease !== (channel === "beta")
    )
      throw new Error("Invalid legacy Desktop release");
    const file = release.assets.find((a: { name: string }) => a.name === name);
    const feed = await json(
      `${releaseBase(version)}${channel === "stable" ? "latest" : "beta"}${target.feedSuffix}.yml`,
      "follow",
    );
    const info = feed.files.find((f: { url: string }) => f.url === name);
    if (!file || !info || feed.version !== version || file.size !== info.size || !file.digest?.startsWith("sha256:"))
      throw new Error("Missing legacy Desktop package");
    sha = release.target_commitish;
    asset = {
      name,
      url: file.browser_download_url,
      size: file.size,
      sha256: file.digest.slice(7),
      sha512: info.sha512,
    };
  }
  if (
    !isSafeDesktopBuildSha(sha) ||
    !asset ||
    typeof asset.sha256 !== "string" ||
    typeof asset.sha512 !== "string" ||
    asset.size > 1024 ** 3 ||
    asset.url !== url ||
    asset.name !== name ||
    !Number.isSafeInteger(asset.size) ||
    asset.size <= 0 ||
    !isSafeDesktopUpdateDigest(asset) ||
    (target.platform === "darwin" && signing?.mac !== true) ||
    (target.platform === "win32" && typeof signing?.win !== "boolean")
  )
    throw new Error("Invalid Desktop update identity");
  return {
    version,
    channel,
    sha,
    summary: "",
    assets: [
      {
        ...asset,
        kind: "desktop",
        target: target.target,
        signing:
          target.platform === "linux"
            ? "not-applicable"
            : target.platform === "darwin" || signing.win
              ? "signed"
              : "unsigned",
      },
    ],
  };
}

export function validateOfficialUpdateInfo(
  info: Record<string, unknown>,
  manifest: OfficialManifest,
  target: DesktopUpdateTarget,
) {
  const asset = manifest.assets[0];
  if (
    !asset ||
    info.version !== manifest.version ||
    !Array.isArray(info.files) ||
    info.packages ||
    (info.stagingPercentage !== undefined && typeof info.stagingPercentage !== "number")
  )
    throw new Error("Unexpected Desktop update");
  const allowed = new Set(
    Object.entries(suffixes)
      .filter(([key]) => key === target.target || (target.platform === "darwin" && key.startsWith("darwin-")))
      .map(([, suffix]) => `Ramulus-${manifest.version}-${suffix}`),
  );
  let matched = false;
  for (const file of info.files) {
    if (!allowed.delete(file?.url)) throw new Error("Unexpected Desktop package");
    if (file.url === asset.name && file.sha512 === asset.sha512 && file.size === asset.size) matched = true;
  }
  if (!matched) throw new Error("Desktop metadata does not match the channel index");
  return asset;
}
