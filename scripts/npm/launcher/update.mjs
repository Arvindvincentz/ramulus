import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { cacheRoot, channelsManifestUrl, fetchAsset, privateDir, t, validateAsset } from "./assets.mjs";

const versionPattern = /^(\d+)\.(\d+)\.(\d+)(?:-beta\.(\d+))?$/;
const tagPattern = /^(?:npm-)?v(\d+\.\d+\.\d+(?:-beta\.\d+)?)$/;

function order(version) {
  const match = version.match(versionPattern);
  if (!match) throw new Error(t("Invalid release version.", "无效的发行版本号。"));
  return [Number(match[1]), Number(match[2]), Number(match[3]), match[4] === undefined ? Infinity : Number(match[4])];
}

function compareVersions(a, b) {
  const right = order(b);
  for (const [i, value] of order(a).entries()) if (value !== right[i]) return value - right[i];
  return 0;
}

/** Select the next release from `https://releases.ramulus.dev/channels.json`. */
export function nextFromChannels(manifest, version, name) {
  if (!manifest || manifest.schema !== 1 || typeof manifest.channels !== "object" || manifest.channels === null) {
    throw new Error(t("Invalid release manifest.", "发行清单无效。"));
  }
  const allowBeta = version.includes("-beta.");
  const entries = [
    manifest.channels.stable && { channel: "stable", data: manifest.channels.stable },
    allowBeta && manifest.channels.beta && { channel: "beta", data: manifest.channels.beta },
  ].filter(Boolean);

  const candidates = entries.flatMap(({ channel, data }) => {
    const nextVersion = data?.npm?.version;
    if (typeof nextVersion !== "string" || !versionPattern.test(nextVersion)) return [];
    if (channel === "stable" && nextVersion.includes("-beta.")) return [];
    if (compareVersions(nextVersion, version) <= 0) return [];
    const distTag = channel === "beta" ? "beta" : "latest";
    const filename = `${name.replace("@ramulus-ai/", "ramulus-ai-")}-${nextVersion}.tgz`;
    const archive = data?.npm?.archives?.[name];
    if (archive) {
      const asset = {
        name: filename,
        size: archive.size,
        sha256: archive.sha256,
        url: archive.url,
        ...(archive.fallbackUrl ? { fallbackUrl: archive.fallbackUrl } : {}),
      };
      validateAsset(asset);
      return [{ version: nextVersion, distTag, asset }];
    }
    return [{ version: nextVersion, distTag, asset: null }];
  });

  return candidates.sort((a, b) => compareVersions(b.version, a.version))[0] ?? null;
}

/** Select the next release from GitHub Releases (supports unified `v*` and legacy `npm-v*`). */
export function nextRelease(releases, version, name) {
  const candidates = releases
    .flatMap((r) => {
      if (!r?.immutable || r.draft || typeof r.tag_name !== "string") return [];
      const match = r.tag_name.match(tagPattern);
      if (!match) return [];
      const nextVersion = match[1];
      if (!version.includes("-beta.") && (r.prerelease || nextVersion.includes("-beta."))) return [];
      if (compareVersions(nextVersion, version) <= 0) return [];
      const filename = `${name.replace("@ramulus-ai/", "ramulus-ai-")}-${nextVersion}.tgz`;
      const file = r.assets?.find((a) => a.name === filename);
      if (!file) return [];
      return [{ release: r, version: nextVersion, filename, file }];
    })
    .sort((a, b) => {
      const diff = compareVersions(b.version, a.version);
      if (diff !== 0) return diff;
      return a.release.tag_name.startsWith("v") ? -1 : 1;
    });

  const best = candidates[0];
  if (!best) return null;
  const { release: next, filename, file } = best;
  if (!file.digest?.startsWith("sha256:")) throw new Error(t("Missing release file.", "缺少发行文件。"));
  const asset = { name: filename, size: file.size, sha256: file.digest.slice(7), url: file.browser_download_url };
  validateAsset(asset);
  if (!asset.url.endsWith(`/${next.tag_name}/${filename}`)) throw new Error(t("Release mismatch.", "发行版本不匹配。"));
  return asset;
}

export async function update(name, version, args) {
  if (args.length && (args.length !== 1 || args[0] !== "--install")) throw new Error("update [--install]");
  let asset = null;
  let distTag = version.includes("-beta.") ? "beta" : "latest";
  let nextVersion = null;
  try {
    const res = await fetch(channelsManifestUrl, { signal: AbortSignal.timeout(8000), redirect: "error" });
    if (res.ok) {
      const choice = nextFromChannels(await res.json(), version, name);
      if (!choice) return console.log(t("No newer verified release found.", "未发现更新的已验证版本。"));
      nextVersion = choice.version;
      distTag = choice.distTag;
      asset = choice.asset;
    }
  } catch {
    // Fall back to GitHub Releases when channels.json is unavailable.
  }

  if (!nextVersion) {
    const response = await fetch("https://api.github.com/repos/ramulus-ai/ramulus/releases?per_page=100", {
      signal: AbortSignal.timeout(15000),
      redirect: "error",
    });
    if (!response.ok) throw new Error(t("Cannot check GitHub releases.", "无法检查 GitHub 发行版本。"));
    asset = nextRelease(await response.json(), version, name);
    if (!asset) return console.log(t("No newer verified release found.", "未发现更新的已验证版本。"));
  }

  const { nodeRollout } = await import("./release-policy.mjs");
  const check = nodeRollout(cacheRoot);
  const eligible = async () => {
    if (!check) return true;
    if (!asset) return false;
    const offered = nextVersion ?? tagPattern.exec(asset.url.split("/").at(-2))?.[1];
    if (!offered) return false;
    await privateDir(cacheRoot);
    return (
      (await check({
        component: "cli",
        channel: offered.includes("-beta.") ? "beta" : "stable",
        version: offered,
        installed: version,
        platform: process.platform,
        sha256: asset.sha256,
      })) !== "hold"
    );
  };
  const paused = t("This CLI update is paused for this installation.", "本机的 CLI 更新已暂停。");
  if (!(await eligible())) {
    if (args.length) throw Error(paused);
    return console.log(paused);
  }
  const targetDisplay = asset ? asset.url : `${name}@${nextVersion}`;
  console.log(targetDisplay);
  if (!args.length) return;
  // Only replace the same global package. An npx or project install must remain local.
  const npm =
    process.env.npm_execpath ||
    (process.platform === "win32"
      ? join(process.execPath, "..", "node_modules", "npm", "bin", "npm-cli.js")
      : join(process.execPath, "..", "../lib/node_modules/npm/bin/npm-cli.js"));
  if (existsSync(npm) && /[/\\]npm-cli\.js$/.test(npm)) {
    const result = spawnSync(process.execPath, [npm, "root", "--global"], { encoding: "utf8", timeout: 10000 });
    const pkg = join(result.stdout?.trim() || "", name);
    if (result.status === 0 && existsSync(pkg) && realpathSync(pkg) === resolve(import.meta.dirname, "..")) {
      const installArgs = asset
        ? [
            npm,
            "install",
            "--global",
            "--offline",
            "--ignore-scripts",
            "--no-audit",
            "--no-fund",
            await fetchAsset(asset),
          ]
        : [
            npm,
            "install",
            "--global",
            "--ignore-scripts",
            "--no-audit",
            "--no-fund",
            `${name}@${nextVersion ?? distTag}`,
          ];
      if (!(await eligible())) throw Error(paused);
      const installed = spawnSync(process.execPath, installArgs, { stdio: "inherit" });
      if (installed.status !== 0) throw new Error(t("Update failed.", "更新失败。"));
      return;
    }
  }
  throw new Error(
    t(
      "This is not a global npm install. Use npx with the release above.",
      "当前并非 npm 全局安装，请通过 npx 运行上述版本。",
    ),
  );
}
