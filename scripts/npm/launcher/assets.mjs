import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { pipeline } from "node:stream/promises";

export const zh = /^(zh|yue)/i.test(
  (process.env.RAMULUS_LOCALE !== "system" && process.env.RAMULUS_LOCALE) ||
    process.env.LC_ALL ||
    process.env.LC_MESSAGES ||
    process.env.LANG ||
    Intl.DateTimeFormat().resolvedOptions().locale,
);
export const t = (en, cn) => (zh ? cn : en);
export const downloads = "https://github.com/ramulus-ai/ramulus/releases/download/";
export const releasesOrigin = "https://releases.ramulus.dev/";
export const channelsManifestUrl = `${releasesOrigin}channels.json`;
export const cacheRoot = process.env.RAMULUS_NPM_CACHE || join(homedir(), ".ramulus-ai");

export async function privateDir(dir) {
  if (!isAbsolute(dir)) throw new Error(t("Use an absolute cache path.", "请设置绝对缓存路径。"));
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const info = await lstat(dir);
  if (!info.isDirectory() || (process.getuid && (info.uid !== process.getuid() || info.mode & 0o077))) {
    throw new Error(t("Use a private cache directory.", "请使用当前用户独占的私有缓存目录。"));
  }
}

export function isTrustedAssetUrl(url, name) {
  if (typeof url !== "string") return false;
  if (url.startsWith(downloads)) {
    const tag = url.slice(downloads.length).split("/")[0];
    return /^(npm-)?v\d+\.\d+\.\d+(-beta\.\d+)?$/.test(tag) && url === `${downloads}${tag}/${name}`;
  }
  if (url.startsWith(releasesOrigin)) {
    const tag = url.slice(releasesOrigin.length).split("/")[0];
    return /^v\d+\.\d+\.\d+(-beta\.\d+)?$/.test(tag) && url === `${releasesOrigin}${tag}/${name}`;
  }
  return false;
}

export function validateAsset({ name, sha256, size, url, fallbackUrl }) {
  if (
    typeof name !== "string" ||
    !/^[a-zA-Z0-9][\w.-]+$/.test(name) ||
    !/^[a-f0-9]{64}$/.test(sha256) ||
    !Number.isSafeInteger(size) ||
    size <= 0 ||
    size > 1024 ** 3 ||
    !isTrustedAssetUrl(url, name) ||
    (fallbackUrl !== undefined && fallbackUrl !== null && !isTrustedAssetUrl(fallbackUrl, name))
  ) {
    throw new Error(t("Invalid release manifest.", "发行清单无效。"));
  }
}

async function matches(path, asset) {
  const info = await lstat(path).catch(() => null);
  if (!info?.isFile() || info.size !== asset.size) return false;
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex") === asset.sha256;
}

async function fetchUrlBody(url) {
  const result = await fetch(url, { signal: AbortSignal.timeout(300000) });
  if (!result.ok || !result.url.startsWith("https://")) throw new Error(`HTTP ${result.status}`);
  return result.body;
}

async function source(asset, dir) {
  if (dir) {
    if (!isAbsolute(dir)) throw new Error(t("Use an absolute offline directory.", "请提供离线文件的绝对目录。"));
    return createReadStream(join(dir, asset.name));
  }
  try {
    return await fetchUrlBody(asset.url);
  } catch (error) {
    if (asset.fallbackUrl && asset.fallbackUrl !== asset.url) {
      return await fetchUrlBody(asset.fallbackUrl);
    }
    throw error;
  }
}

export async function fetchAsset(asset, root = cacheRoot, dir = process.env.RAMULUS_NPM_OFFLINE_DIR) {
  validateAsset(asset);
  await privateDir(root);
  const folder = join(root, asset.sha256);
  await privateDir(folder);
  const file = join(folder, asset.name);
  if (await matches(file, asset)) return file;
  const scratch = await mkdtemp(join(folder, "fetch-"));
  const temp = join(scratch, asset.name);
  try {
    console.error(t("Verifying release file", "正在获取并校验发行文件"), asset.name);
    let size = 0;
    await pipeline(
      await source(asset, dir),
      async function* (body) {
        for await (const chunk of body) {
          size += chunk.length;
          if (size > asset.size) throw new Error("size");
          yield chunk;
        }
      },
      createWriteStream(temp, { mode: 0o600, flags: "wx" }),
    );
    if (!(await matches(temp, asset))) throw new Error("digest");
    await rename(temp, file);
    return file;
  } catch {
    if (await matches(file, asset)) return file;
    throw new Error(
      t(
        "Download or SHA-256 check failed. Retry or set RAMULUS_NPM_OFFLINE_DIR.",
        "下载或 SHA-256 校验失败。请重试或指定 RAMULUS_NPM_OFFLINE_DIR。",
      ),
    );
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

export async function installHost(asset, name, version, root = cacheRoot) {
  validateAsset(asset);
  await privateDir(root);
  const folder = join(root, asset.sha256);
  await privateDir(folder);
  const dest = join(folder, "runtime");
  async function ready(path) {
    try {
      if (!(await lstat(path)).isDirectory()) return false;
      const files = [
        "start.mjs",
        "host/main.mjs",
        "host/web/index.html",
        "host/supervisor.mjs",
        "cli/main.mjs",
        "node_modules/better-sqlite3/package.json",
        "node_modules/node-pty/package.json",
        "runtimes/manifest.json",
      ];
      const pkg = JSON.parse(await readFile(join(path, "package.json"), "utf8"));
      if (pkg.name !== name || pkg.version !== version) return false;
      // Older Host archives did not include a virtual desktop or Computer.
      if (pkg.files?.includes("linux-onboard.mjs")) files.push("linux-onboard.mjs");
      if (pkg.files?.includes("linux-setup.mjs")) files.push("linux-setup.mjs");
      if (pkg.files?.includes("virtual-desktop.mjs")) files.push("virtual-desktop.mjs", "bin/ramulus-computer");
      const entries = await Promise.all(files.map((file) => lstat(join(path, file))));
      return entries.every(
        (info, i) =>
          info.isFile() && info.size > 0 && (files[i] !== "bin/ramulus-computer" || (info.mode & 0o111) !== 0),
      );
    } catch {
      return false;
    }
  }
  if (await ready(dest)) return dest;
  const file = await fetchAsset(asset, root);
  const scratch = await mkdtemp(join(folder, "install-"));
  try {
    const tar = process.platform === "win32" ? join(process.env.SystemRoot, "System32", "tar.exe") : "/usr/bin/tar";
    const result = spawnSync(tar, ["-xzf", file, "-C", scratch], {
      timeout: 90000,
      windowsHide: true,
      env: { ...process.env, TAR_OPTIONS: "" },
    });
    const pkg = join(scratch, "package");
    if (result.status !== 0 || !(await ready(pkg)))
      throw new Error(
        t("Cannot unpack Host. Check tar and the package version.", "无法解压 Host，请检查 tar 和安装包版本。"),
      );
    // A previous extraction may have been partially cleared. Move it out of the way
    // only after fully staging a replacement. Never mutate a working installation.
    if (await ready(dest)) return dest;
    try {
      await rename(dest, join(scratch, "incomplete"));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    try {
      await rename(pkg, dest);
    } catch (error) {
      if (!(await ready(dest))) throw error;
    }
    return dest;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
