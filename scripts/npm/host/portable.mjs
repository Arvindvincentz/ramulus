// Assemble on the Linux runner from the exact Host archive that passed the npm smoke test.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";
import { buildVersion } from "../../release-version.mjs";
import { standaloneIdentity, target } from "./start.mjs";

const read = (file) => readFileSync(file, "utf8").trim();
const hash = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
const nodeVersion = read(new URL("../../../.node-version", import.meta.url));
// From the upstream SHASUMS256.txt for this exact Node distribution.
const nodeDistributions = {
  "24.22.2": {
    npm: "11.19.1",
    sha256: {
      arm64: "eb187837a2230d4047161ac0be008584e16b46f726e9c9490ee35dc6b17d9ba8",
      x64: "48cc0e21e048790e54c0cf5749c2725005313d652651c40b7a21feb9697aaf75",
    },
  },
};

const launcher = `#!/bin/sh
set -eu
umask 077
root=$(CDPATH= cd -P -- "$(dirname -- "$0")" && pwd)
export PATH="$root/bin:$PATH"
exec "$root/bin/node" "$root/start.mjs" "$@"
`;

// Upstream bin links use /usr/bin/env node. Direct invocation must also work on a bare server.
function npmLauncher(command) {
  return `#!/bin/sh
set -eu
here=$(CDPATH= cd -P -- "$(dirname -- "$0")" && pwd)
export PATH="$here:$PATH"
exec "$here/node" "$here/../lib/node_modules/npm/bin/${command}-cli.js" "$@"
`;
}

const unit = `[Unit]
Description=Ramulus Host

[Service]
ExecStart=%h/.local/opt/ramulus-host/ramulus-host serve
Restart=on-failure
RestartSec=5
UMask=0077

[Install]
WantedBy=default.target
`;

export function verifyInputs(host, runtime, arch) {
  const expected = nodeDistributions[nodeVersion]?.sha256[arch];
  if (!expected || hash(runtime) !== expected) throw new Error("Unexpected Node archive");
  const digest = hash(host);
  const name = `ramulus-ai-host-linux-${arch}-gnu-`;
  const suffix = basename(host);
  if (!suffix.startsWith(name) || read(`${host}.sha256`) !== `${digest}  ${suffix}`)
    throw new Error("Unexpected Host archive");
}

export function portable(out, version, runtime) {
  const platform = target();
  if (platform?.libc?.[0] !== "glibc") throw new Error("Build on the target Linux glibc runner");
  buildVersion(version);
  const stem = `ramulus-ai-host-linux-${process.arch}-gnu-${version}`;
  const host = join(out, `${stem}.tgz`);
  verifyInputs(host, runtime, process.arch);
  const name = `${stem}.tar.gz`;
  const file = join(out, name);
  if (existsSync(file) || existsSync(`${file}.sha256`)) throw new Error("Portable archive already exists");
  const stage = mkdtempSync(join(out, ".portable-"));
  const { bin } = standaloneIdentity(version);
  const dir = join(stage, bin);
  try {
    mkdirSync(dir);
    const tar = (...args) => execFileSync("tar", args, { cwd: dir, timeout: 180000 });
    tar("-xzf", host, "--strip-components=1");
    const pkg = JSON.parse(read(join(dir, "package.json")));
    if (pkg.name !== platform.name || pkg.version !== version || pkg.scripts)
      throw new Error("Unexpected Host metadata");
    for (const item of ["start.mjs", "legal/dependencies.txt", "host/web/legal/dependencies.txt", "LICENSE"]) {
      if (!read(join(dir, item))) throw new Error(`Missing ${item}`);
    }
    const prefix = `node-v${nodeVersion}-linux-${process.arch}`;
    const npmPath = "lib/node_modules/npm";
    tar("-xJf", runtime, "--strip-components=1", `${prefix}/bin/node`, `${prefix}/${npmPath}`);
    writeFileSync(join(dir, "legal/node-LICENSE.txt"), tar("-xOJf", runtime, `${prefix}/LICENSE`), { flag: "wx" });
    const npmDir = join(dir, npmPath);
    const npm = JSON.parse(read(join(npmDir, "package.json")));
    if (npm.name !== "npm" || npm.version !== nodeDistributions[nodeVersion].npm || !read(join(npmDir, "LICENSE")))
      throw new Error("Unexpected bundled npm distribution");
    copyFileSync(join(npmDir, "LICENSE"), join(dir, "legal/npm-LICENSE.txt"));
    const notices = new URL(`../../licenses/npm-${npm.version}.txt`, import.meta.url);
    copyFileSync(notices, join(dir, "legal/npm-dependencies.txt"));
    for (const command of ["npm", "npx"]) {
      const entry = `bin/${command}-cli.js`;
      if (npm.bin?.[command] !== entry || !read(join(npmDir, entry))) throw new Error(`Missing ${entry}`);
      writeFileSync(join(dir, "bin", command), npmLauncher(command), { mode: 0o755, flag: "wx" });
    }
    for (const tool of ["uv", "uvx", "rg"]) symlinkSync(`../runtimes/bin/${tool}`, join(dir, "bin", tool));
    writeFileSync(join(dir, bin), launcher, { mode: 0o755, flag: "wx" });
    writeFileSync(join(dir, `${bin}.service`), unit.replaceAll("ramulus-host", bin), { flag: "wx" });
    tar("-czf", file, "--owner=0", "--group=0", "-C", stage, bin);
    const checksum = `${hash(file)}  ${name}`;
    writeFileSync(`${file}.sha256`, `${checksum}\n`, { flag: "wx" });
    console.log(checksum);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const [out, version, runtime] = process.argv.slice(2);
  portable(resolve(out), version, resolve(runtime));
}
