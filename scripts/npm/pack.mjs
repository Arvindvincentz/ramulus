// Assemble distributable artifacts in a clean staging tree. Never publish workspace manifests.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { npmNotices } from "../distribution-notices.mjs";
import { releaseVersion } from "../release-version.mjs";
import { downloads, validateAsset } from "./launcher/assets.mjs";

const base = import.meta.dirname;
const root = resolve(base, "../..");
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const writeJson = (path, data) => writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`);
const hash = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
const native = /^ramulus-ai-host-(darwin-(?:arm64|x64)|win32-(?:arm64|x64)|linux-(?:arm64|x64)-(?:gnu|musl))-/;

export function releaseAssets(dir, version, desktop) {
  const assets = readJson(desktop);
  if (!assets.length || !assets.every((a) => /^Ramulus-[\w.-]+\.(?:dmg|exe|AppImage|rpm|deb)$/.test(a.name)))
    throw new Error("Expected Desktop installers");
  const seen = new Set();
  for (const file of readdirSync(dir, { withFileTypes: true })) {
    const match = file.name.match(native);
    if (!match || !file.name.endsWith(".tgz")) continue;
    if (!file.isFile() || file.name !== `${match[0] + version}.tgz` || seen.has(match[1]))
      throw new Error("Unmatched Host version or platform");
    const archive = join(dir, file.name);
    const pkg = JSON.parse(execFileSync("tar", ["-xOzf", archive, "package/package.json"], { encoding: "utf8" }));
    if (
      pkg.name !== `@ramulus-ai/host-${match[1]}` ||
      pkg.version !== version ||
      pkg.bin?.["ramulus-host"] !== "./start.mjs" ||
      pkg.scripts ||
      pkg.private
    )
      throw new Error("Unexpected Host package metadata");
    const files = new Set(
      execFileSync("tar", ["-tzf", archive], { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 }).split(/\r?\n/),
    );
    for (const item of [
      "start.mjs",
      "host/main.mjs",
      "cli/main.mjs",
      "host/web/index.html",
      "host/supervisor.mjs",
      "legal/dependencies.txt",
    ]) {
      if (!files.has(`package/${item}`)) throw new Error(`Missing ${item} in Host archive`);
    }
    seen.add(match[1]);
    const bytes = readFileSync(join(dir, file.name));
    assets.push({
      name: file.name,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      size: bytes.length,
      url: `${downloads}npm-v${version}/${file.name}`,
    });
  }
  if (!seen.size) throw new Error("Build and smoke-test native Host archives before the launcher");
  for (const asset of assets) validateAsset(asset);
  return assets.sort((a, b) => a.name.localeCompare(b.name));
}

function pack(dir, out, version) {
  const pkg = readJson(join(dir, "package.json"));
  if (
    !/^(?:ramulus-ai|@ramulus-ai\/(?:host(?:-[a-z0-9-]+)?|sdk|relay|plugin-sdk|create-plugin))$/.test(pkg.name) ||
    pkg.private ||
    pkg.version !== version ||
    pkg.scripts ||
    pkg.publishConfig?.access !== "public"
  )
    throw new Error(`Unexpected distribution manifest ${pkg.name}`);
  const args = ["pack", "--json", "--ignore-scripts", "--offline", "--pack-destination", out];
  const npm =
    process.platform === "win32"
      ? resolve(process.execPath, "../node_modules/npm/bin/npm-cli.js")
      : process.env.npm_execpath;
  const useNode = !!npm?.endsWith("npm-cli.js");
  const [meta] = JSON.parse(
    execFileSync(useNode ? process.execPath : "npm", useNode ? [npm, ...args] : args, {
      cwd: dir,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    }),
  );
  const allowed = meta.files.every(({ path }) => !/(^|\/)\.|\.(?:pem|pfx|p12|jks|key|map|sqlite|db|log)$/i.test(path));
  const path = join(out, meta.filename);
  if (
    !allowed ||
    !meta.files.some((f) => f.path === "LICENSE") ||
    !meta.files.some((f) => f.path.includes("dependencies.txt"))
  ) {
    rmSync(path);
    throw new Error(`Unexpected files or missing notices in ${meta.filename}`);
  }
  const digest = hash(path);
  writeFileSync(`${path}.sha256`, `${digest}  ${meta.filename}\n`);
  console.log(meta.filename, meta.size, digest);
}

async function buildLauncher(stage, version, assets, name) {
  const dir = join(stage, name === "ramulus-ai" ? "launcher" : "server");
  const bin = name === "ramulus-ai" ? "ramulus-ai" : "ramulus-host";
  mkdirSync(dir);
  for (const file of [
    "desktop/app.mjs",
    "host/start.mjs",
    "launcher/main.mjs",
    "launcher/update.mjs",
    "launcher/assets.mjs",
  ]) {
    mkdirSync(join(dir, file.split("/")[0]), { recursive: true });
    copyFileSync(join(base, file), join(dir, file));
  }
  for (const file of ["README.md", "README.zh-CN.md"]) copyFileSync(join(base, file), join(dir, file));
  chmodSync(join(dir, "launcher/main.mjs"), 0o755);
  const esbuild = createRequire(join(root, "apps/desktop/package.json"))("esbuild");
  const shared = {
    absWorkingDir: root,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node24",
    legalComments: "inline",
    define: { "process.env.RAMULUS_RELEASE_VERSION": JSON.stringify(version) },
    banner: { js: 'import {createRequire as __r} from "node:module";const require=__r(import.meta.url);' },
  };
  await esbuild.build({
    ...shared,
    entryPoints: ["apps/cli/src/main.ts"],
    outdir: join(dir, "cli"),
    splitting: true,
    outExtension: { ".js": ".mjs" },
    chunkNames: "chunks/[name]-[hash]",
  });
  await esbuild.build({
    ...shared,
    entryPoints: ["packages/host-service/src/supervisor.ts"],
    outfile: join(dir, "cli/chunks/supervisor.mjs"),
  });
  npmNotices(dir, ["cli"]);
  writeJson(join(dir, "assets.json"), assets);
  writeJson(join(dir, "package.json"), {
    name,
    version,
    description:
      name === "ramulus-ai"
        ? "Ramulus CLI, browser Workbench and desktop launcher"
        : "On-demand local Ramulus Host with browser Workbench",
    type: "module",
    license: "Apache-2.0",
    homepage: "https://ramulus.dev",
    repository: { type: "git", url: "git+https://github.com/ramulus-ai/ramulus.git", directory: "scripts/npm" },
    engines: { node: ">=24.22.2" },
    bin: { [bin]: "./launcher/main.mjs" },
    publishConfig: { access: "public" },
    files: ["assets.json", "cli", "launcher", "host", "desktop", "legal", "LICENSE", "README.md", "README.zh-CN.md"],
  });
  return dir;
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      version: { type: "string" },
      out: { type: "string" },
      runtime: { type: "string" },
      hosts: { type: "string" },
      desktop: { type: "string" },
    },
  });
  const [mode] = positionals;
  if (positionals.length !== 1 || !["host", "launcher", "developer"].includes(mode) || !values.out)
    throw new Error("pack.mjs host|launcher|developer --out <folder> --version <version>");
  const version = releaseVersion(`v${values.version}`);
  const out = resolve(values.out);
  mkdirSync(out, { recursive: true });
  const stage = mkdtempSync(join(out, ".stage-"));
  try {
    if (mode === "host") {
      const { buildHost } = await import("./host/build.mjs");
      const dir = join(stage, "platform");
      await buildHost({ root, dir, version, runtime: values.runtime && resolve(values.runtime) });
      pack(dir, out, version);
    } else if (mode === "developer") {
      const { buildDeveloper } = await import("./developer/build.mjs");
      await buildDeveloper({ root, dir: stage, version });
      for (const folder of readdirSync(stage)) pack(join(stage, folder), out, version);
    } else {
      const assets = releaseAssets(
        resolve(values.hosts ?? out),
        version,
        values.desktop ?? join(base, "desktop-assets.json"),
      );
      for (const name of ["ramulus-ai", "@ramulus-ai/host"])
        pack(await buildLauncher(stage, version, assets, name), out, version);
    }
  } finally {
    if (existsSync(stage)) rmSync(stage, { recursive: true, force: true });
  }
}
if (import.meta.main) await main();
