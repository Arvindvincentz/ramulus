import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { fetchAsset, t, validateAsset } from "./assets.mjs";

const tagPattern = /^npm-v(\d+)\.(\d+)\.(\d+)(?:-beta\.(\d+))?$/;
function order(tag) {
  const match = tag.match(tagPattern);
  return [Number(match[1]), Number(match[2]), Number(match[3]), match[4] === undefined ? Infinity : Number(match[4])];
}
function compare(a, b) {
  const right = order(b);
  for (const [i, value] of order(a).entries()) if (value !== right[i]) return value - right[i];
  return 0;
}
export function nextRelease(releases, version, name) {
  const current = `npm-v${version}`;
  const next = releases
    .filter(
      (r) =>
        r.immutable &&
        !r.draft &&
        tagPattern.test(r.tag_name) &&
        (version.includes("-beta.") || (!r.prerelease && !r.tag_name.includes("-beta."))) &&
        compare(r.tag_name, current) > 0,
    )
    .sort((a, b) => compare(b.tag_name, a.tag_name))[0];
  if (!next) return null;
  const filename = `${name.replace("@ramulus-ai/", "ramulus-ai-")}-${next.tag_name.slice(5)}.tgz`;
  const file = next.assets.find((a) => a.name === filename);
  if (!file || !file.digest?.startsWith("sha256:")) throw new Error(t("Missing release file.", "缺少发行文件。"));
  const asset = { name: filename, size: file.size, sha256: file.digest.slice(7), url: file.browser_download_url };
  validateAsset(asset);
  if (!asset.url.endsWith(`/${next.tag_name}/${filename}`)) throw new Error(t("Release mismatch.", "发行版本不匹配。"));
  return asset;
}

export async function update(name, version, args) {
  if (args.length && (args.length !== 1 || args[0] !== "--install")) throw new Error("update [--install]");
  const response = await fetch("https://api.github.com/repos/ramulus-ai/ramulus/releases?per_page=100", {
    signal: AbortSignal.timeout(15000),
    redirect: "error",
  });
  if (!response.ok) throw new Error(t("Cannot check GitHub releases.", "无法检查 GitHub 发行版本。"));
  const asset = nextRelease(await response.json(), version, name);
  if (!asset) return console.log(t("No newer verified release found.", "未发现更新的已验证版本。"));
  console.log(asset.url);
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
      const file = await fetchAsset(asset);
      const installed = spawnSync(
        process.execPath,
        [npm, "install", "--global", "--offline", "--ignore-scripts", "--no-audit", "--no-fund", file],
        { stdio: "inherit" },
      );
      if (installed.status !== 0) throw new Error(t("Update failed.", "更新失败。"));
      return;
    }
  }
  throw new Error(
    t(
      "This is not a global npm install. Use npx with the URL above.",
      "当前并非 npm 全局安装，请通过 npx 运行上述地址。",
    ),
  );
}
