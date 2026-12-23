import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  validateNativeBinaryForTarget,
  verifyPackagedResources,
} from "../../../apps/desktop/scripts/verify-packaged-host.mjs";
import { npmNotices, toolVersions } from "../../distribution-notices.mjs";
import { buildVersion } from "../../release-version.mjs";
import { resolveBuildSha, standaloneIdentity, target } from "./start.mjs";

const read = (file) => readFileSync(file, "utf8");
const json = (file) => JSON.parse(read(file));
const write = (file, value) => writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
const digest = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");

const entries = {
  hostEntry: "host/main.mjs",
  supervisor: "host/supervisor.mjs",
  mcpWorker: "host/mcp-code-worker.mjs",
  walCheckpointWorker: "host/wal-checkpoint-worker.mjs",
  ptyHolder: "host/pty-holder.mjs",
  agentHolder: "host/agent-holder.mjs",
  runtimes: "runtimes/manifest.json",
};

function copy(src, dest) {
  cpSync(src, dest, {
    recursive: true,
    filter(file) {
      const stat = lstatSync(file);
      if ((!stat.isFile() && !stat.isDirectory()) || /^\.|\.(?:pem|key|p12|pfx|jks|map)$/i.test(basename(file))) {
        throw new Error(`Unexpected Host package input: ${file}`);
      }
      return true;
    },
  });
}

// Mirrors the existing Desktop build-manifest format so pre-staged and fresh builds use the same checks.
function treeDigest(dir) {
  const hash = createHash("sha256");
  function walk(path, prefix) {
    for (const entry of readdirSync(path, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const file = join(path, entry.name);
      const relative = prefix + entry.name;
      if (entry.isDirectory()) {
        hash.update(`D:${relative}\0`);
        walk(file, `${relative}/`);
      } else {
        hash.update(`F:${relative}\0`).update(readFileSync(file)).update("\0");
      }
    }
  }
  walk(dir, "");
  return hash.digest("hex");
}

export function verifyHostStamp(dir, version) {
  const host = read(join(dir, "host/main.mjs"));
  const chunks = join(dir, "cli/chunks");
  const cli = readdirSync(chunks)
    .filter((file) => /^introspection-.*\.mjs$/.test(file))
    .some((file) => read(join(chunks, file)).includes(`CLI_VERSION = "${version}"`));
  if (!host.includes(`HOST_VERSION = "${version}"`) || !cli) throw new Error(`Expected Host and CLI ${version}`);
  const web = join(dir, "host/web");
  if (
    !read(join(web, "sw.js")).includes(`"release":{"version":"${version}"`) ||
    !/\bremote:(?:!1|false),remoteModules:/.test(read(join(web, "index.html")))
  ) {
    throw new Error(`Rebuild same-origin @ramulus/web with VITE_RAMULUS_RELEASE_VERSION=${version}`);
  }
}

function copyRuntime(source, dir, version) {
  verifyPackagedResources(source, {
    platform: process.platform,
    arch: process.arch,
    requireRuntimes: true,
    requireWeb: true,
  });
  const manifest = json(join(source, "host/build-manifest.json"));
  const tools = json(join(source, entries.runtimes));
  if (manifest.schemaVersion !== 1 || tools.platform !== process.platform || tools.arch !== process.arch) {
    throw new Error("Build a Host package on its target platform");
  }
  for (const [id, expected] of Object.entries(toolVersions)) {
    if (tools.runtimes[id].version?.split(/\s+/)[1] !== expected) throw new Error(`Expected ${id} ${expected}`);
  }
  for (const [key, file] of Object.entries(entries)) {
    copy(join(source, file), join(dir, file));
    if (digest(join(dir, file)) !== manifest[key]) throw new Error(`Host manifest mismatch: ${file}`);
  }
  for (const [key, sub] of Object.entries({ cli: "cli", builtins: "builtins", web: "host/web" })) {
    copy(join(source, sub), join(dir, sub));
    if (treeDigest(join(dir, sub)) !== manifest[key]) throw new Error(`Host manifest mismatch: ${sub}`);
  }
  copy(join(source, "runtimes/bin"), join(dir, "runtimes/bin"));
  verifyHostStamp(dir, version);
  write(join(dir, "host/package.json"), { private: true, type: "module" });
  // The staging timestamp isn't part of the installed runtime identity.
  delete tools.generatedAt;
  write(join(dir, entries.runtimes), tools);
  manifest.runtimes = digest(join(dir, entries.runtimes));
  manifest.distribution = "npm";
  write(join(dir, "host/build-manifest.json"), manifest);
}

function nativeFile(src, dst) {
  const check = validateNativeBinaryForTarget(src, process.platform, process.arch);
  if (!check.ok) throw new Error(`Invalid Host native file ${basename(src)}: ${check.reason}`);
  copy(src, dst);
}

export function bundleLinuxSetup(root, dir) {
  const esbuild = createRequire(join(root, "apps/host/package.json"))("esbuild");
  esbuild.buildSync({
    entryPoints: ["linux-setup.mjs", "linux-onboard.mjs"].map((file) => join(import.meta.dirname, file)),
    outdir: dir,
    outExtension: { ".js": ".mjs" },
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node24",
  });
}

export function stageComputerBinary(dir, env = process.env) {
  const source = env.RAMULUS_COMPUTER_BINARY?.trim();
  if (!source) return null;
  const relative = process.platform === "win32" ? "bin/ramulus-computer.exe" : "bin/ramulus-computer";
  const dest = join(dir, relative);
  mkdirSync(dirname(dest), { recursive: true });
  nativeFile(source, dest);
  return relative;
}

// Only ship runtime JavaScript, licenses and the current platform's native files. In particular,
// Linux node-pty builds into build/Release, which its upstream npm "files" would otherwise omit.
function stageAddon(root, source, dir, name, platform) {
  const from = join(source, "host/node_modules", name);
  const dest = join(dir, "node_modules", name);
  const pkg = json(join(from, "package.json"));
  const installed = join(root, "apps/host/node_modules", name);
  if (pkg.name !== name || pkg.version !== json(join(installed, "package.json")).version) {
    throw new Error(`Stale Host dependency ${name}`);
  }
  copy(join(from, "LICENSE"), join(dest, "LICENSE"));
  for (const file of readdirSync(join(from, "lib"), { recursive: true })) {
    if (/\.js$/.test(file) && !file.endsWith(".test.js")) copy(join(from, "lib", file), join(dest, "lib", file));
  }
  const { version, license, main, exports } = pkg;
  write(join(dest, "package.json"), { name, version, license, main, exports });
  if (name === "better-sqlite3") {
    // Desktop's platform filter only stages linux-*, so use the same locked package for musl.
    const musl = platform.libc?.[0] === "musl";
    const file = `prebuilds/${musl ? "linuxmusl" : process.platform}-${process.arch}.node`;
    nativeFile(join(musl ? installed : from, file), join(dest, file));
  } else {
    const folder = `prebuilds/${process.platform}-${process.arch}`;
    const binaries = existsSync(join(from, folder, "pty.node")) ? folder : "build/Release";
    const files = ["pty.node"];
    if (process.platform === "darwin") files.push("spawn-helper");
    if (process.platform === "win32") {
      files.push(
        "conpty.node",
        "conpty_console_list.node",
        "winpty.dll",
        "winpty-agent.exe",
        "conpty/conpty.dll",
        "conpty/OpenConsole.exe",
      );
    }
    for (const file of files) nativeFile(join(from, binaries, file), join(dest, folder, file));
  }
  return version;
}

function notices(root, dir) {
  npmNotices(dir, ["host", "cli", "web"]);
  for (const name of [`uv-${toolVersions.uv}.txt`, `ripgrep-${toolVersions.rg}.txt`, "pcre2-10.43.txt"]) {
    copy(join(root, "scripts/licenses", name), join(dir, "legal", name));
  }
  npmNotices(dir, ["host", "cli", "web"], true);
}

async function stage(root, temp, version) {
  const { bundleHostRuntime } = await import(pathToFileURL(join(root, "apps/desktop/scripts/bundle-computer.ts")).href);
  const previous = process.env.RAMULUS_RELEASE_VERSION;
  try {
    process.env.RAMULUS_RELEASE_VERSION = version;
    bundleHostRuntime(temp, { distribution: "npm", managedRuntimes: { requireBundled: true } });
  } finally {
    if (previous === undefined) delete process.env.RAMULUS_RELEASE_VERSION;
    else process.env.RAMULUS_RELEASE_VERSION = previous;
  }
}

export async function buildHost({
  root,
  dir,
  version,
  runtime,
  buildSha: configuredBuildSha = process.env.RAMULUS_BUILD_SHA,
}) {
  buildVersion(version);
  const buildSha = resolveBuildSha(configuredBuildSha, version);
  const platform = target();
  if (!platform) throw new Error("Unsupported Host platform");
  mkdirSync(dir, { recursive: true });
  if (!lstatSync(dir).isDirectory() || readdirSync(dir).length) throw new Error("Use an empty Host package directory");
  const source = runtime || mkdtempSync(join(tmpdir(), "ramulus-host-build-"));
  try {
    if (!runtime) await stage(root, source, version);
    copyRuntime(source, dir, version);
    const dependencies = {};
    for (const name of ["better-sqlite3", "node-pty"])
      dependencies[name] = stageAddon(root, source, dir, name, platform);
    const voice = `sherpa-onnx-${process.platform === "win32" ? "win" : process.platform}-${process.arch}`;
    const bridge = join(source, "host/node_modules", voice);
    if (existsSync(bridge)) {
      const { name, version, license } = json(join(bridge, "package.json"));
      if (name !== voice || version !== json(join(root, "apps/host/node_modules", voice, "package.json")).version)
        throw new Error("Stale Host voice bridge");
      const dest = join(dir, "node_modules", voice);
      nativeFile(join(bridge, "sherpa-onnx.node"), join(dest, "sherpa-onnx.node"));
      write(join(dest, "package.json"), { name, version, license, main: "sherpa-onnx.node" });
      dependencies[voice] = version;
    }
    const computerFile = stageComputerBinary(dir);
    notices(root, dir);
    if (computerFile && process.platform === "linux") {
      // Host-only releases may carry forward an older Desktop source asset.
      execFileSync("bash", ["scripts/linux-driver-source.sh", join(dir, "legal/Ramulus-computer-source.tar.gz")], {
        cwd: root,
      });
      bundleLinuxSetup(root, dir);
      copyFileSync(join(import.meta.dirname, "virtual-desktop.mjs"), join(dir, "virtual-desktop.mjs"));
    }
    for (const name of ["start.mjs", "README.md", "README.zh-CN.md"])
      copyFileSync(join(import.meta.dirname, name), join(dir, name));
    const files = [
      "start.mjs",
      "host",
      "cli",
      "builtins",
      "runtimes",
      "legal",
      "LICENSE",
      "README.md",
      "README.zh-CN.md",
      ...(computerFile ? ["bin"] : []),
      ...(computerFile && process.platform === "linux"
        ? ["virtual-desktop.mjs", "linux-setup.mjs", "linux-onboard.mjs"]
        : []),
    ];
    const manifest = {
      ...platform,
      version,
      ...(buildSha ? { buildSha } : {}),
      description: "Local Ramulus Host, browser workbench and CLI",
      license: "Apache-2.0",
      homepage: "https://ramulus.dev/",
      repository: { type: "git", url: "git+https://github.com/ramulus-ai/ramulus.git", directory: "apps/host" },
      type: "module",
      engines: { node: ">=24.22.2 <25" },
      bin: { [standaloneIdentity(version).bin]: "./start.mjs" },
      private: true,
      dependencies,
      bundleDependencies: Object.keys(dependencies),
      files,
    };
    write(join(dir, "package.json"), manifest);
    for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
      const path = join(entry.parentPath, entry.name);
      const exec =
        entry.isDirectory() ||
        path === join(dir, "start.mjs") ||
        path === join(dir, "cli/main.mjs") ||
        entry.name === "spawn-helper" ||
        dirname(path) === join(dir, "runtimes/bin") ||
        (computerFile !== null && path === join(dir, computerFile));
      chmodSync(path, exec ? 0o755 : 0o644);
    }
    // Windows holds a file lock on loaded DLLs. Release both addons before removing the pack tree.
    execFileSync(
      process.execPath,
      [
        "--input-type=commonjs",
        "-e",
        'require("./node_modules/node-pty"); const Database = require("./node_modules/better-sqlite3"); new Database(":memory:").close();',
      ],
      { cwd: dir, windowsHide: true, timeout: 15_000 },
    );
    return manifest;
  } finally {
    if (!runtime) rmSync(source, { recursive: true, force: true });
  }
}
