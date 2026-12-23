import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { PUBLIC_NPM_PACKAGES } from "../../release-channels.mjs";
import { target } from "../host/start.mjs";
import { distributionTarget, releaseAssets } from "../pack.mjs";
import { downloads, fetchAsset, installHost, releasesOrigin, validateAsset } from "./assets.mjs";
import { nextFromChannels, nextRelease } from "./update.mjs";

const version = "0.2.0-beta.2";
const platform = "darwin-arm64";

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "ramulus npm "));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("doctor explains on-demand startup without masking service failures or fetching the Host", (t) => {
  const dir = fixture(t);
  const main = join(dir, "launcher/main.mjs");
  for (const folder of ["cli", "desktop", "host", "launcher"]) mkdirSync(join(dir, folder));
  for (const file of [
    "launcher/main.mjs",
    "launcher/pwa.mjs",
    "launcher/assets.mjs",
    "launcher/update.mjs",
    "desktop/app.mjs",
    "host/start.mjs",
  ]) {
    copyFileSync(join(import.meta.dirname, "..", file), join(dir, file));
  }
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "ramulus-ai", version }));
  const name = target().name.replace("@ramulus-ai/", "ramulus-ai-");
  writeFileSync(join(dir, "assets.json"), JSON.stringify([{ name: `${name}-${version}.tgz` }]));
  writeFileSync(
    join(dir, "cli/main.mjs"),
    'console.log(process.argv[3] === "status" ? process.env.TEST_STATUS : "service diagnosis")',
  );
  function run(overrides, args = ["doctor"]) {
    const state = {
      baseUrl: "http://127.0.0.1:14317",
      state: "absent",
      connection: "unreachable",
      startup: "allowed",
      diagnostics: { issue: "runtime_missing" },
      ...overrides,
    };
    return execFileSync(process.execPath, [main, ...args], {
      encoding: "utf8",
      stdio: "pipe",
      env: { HOME: dir, USERPROFILE: dir, LANG: "en_US.UTF-8", TEST_STATUS: JSON.stringify(state) },
    });
  }
  assert.match(run({}, ["--help"]), /serve \[--virtual-desktop\]/);
  assert.throws(
    () => run({ state: "running", connection: "connected" }, ["serve", "--virtual-desktop"]),
    /Stop the running Host/,
  );
  assert.throws(() => run({}, ["setup", "--json", "--install"]), /setup \[--browser\]/);
  assert.throws(() => run({}, ["web", "--virtual-desktop"]), /web \[--pair\]/);
  assert.match(run({}), /ramulus-ai --port 14317 serve/);
  assert.match(run({}, ["--port", "15317", "doctor"]), /ramulus-ai --port 15317 serve/);
  assert.equal(existsSync(join(dir, ".ramulus-ai")), false);
  assert.match(run({ state: "unconfirmed" }), /service diagnosis/);
  assert.match(run({ startup: "suppressed" }), /service diagnosis/);
  assert.match(run({ diagnostics: { issue: "port_conflict_foreign" } }), /service diagnosis/);
  assert.match(run({}, ["doctor", "--json"]), /service diagnosis/);
});

function asset(text, origin = downloads, prefix = "v") {
  const name = `ramulus-ai-${version}.tgz`;
  return {
    name,
    size: Buffer.byteLength(text),
    sha256: createHash("sha256").update(text).digest("hex"),
    url: `${origin}${prefix}${version}/${name}`,
  };
}

test("accepts only pinned first-party release assets and canonical filenames", () => {
  const item = asset("content");
  validateAsset(item);
  validateAsset(asset("content", releasesOrigin, "v"));
  validateAsset(asset("content", downloads, "npm-v"));
  validateAsset({ ...item, fallbackUrl: asset("content", releasesOrigin, "v").url });
  for (const data of [
    { name: "../app" },
    { url: item.url.replace("ramulus-ai/", "someone/") },
    { url: `${item.url}?other` },
    { fallbackUrl: "https://evil.invalid/v0.2.0-beta.2/ramulus-ai-0.2.0-beta.2.tgz" },
    { sha256: "abc" },
    { size: 0 },
  ]) {
    assert.throws(() => validateAsset({ ...item, ...data }));
  }
  assert.equal(existsSync(join(import.meta.dirname, "../desktop-assets.json")), false);
});

test("checks the actual bytes before use, repairs corrupted cache and never falls through to the network offline", async (t) => {
  const dir = fixture(t);
  const cache = join(dir, "cache");
  const entry = asset("expected");
  const source = join(dir, entry.name);
  writeFileSync(source, "mismatch");
  await assert.rejects(fetchAsset(entry, cache, dir));
  writeFileSync(source, "expected");
  const file = await fetchAsset(entry, cache, dir);
  writeFileSync(file, "mismatch");
  assert.equal(readFileSync(await fetchAsset(entry, cache, dir), "utf8"), "expected");
  rmSync(source);
  assert.equal(await fetchAsset(entry, cache, dir), file);
});

test("rejects missing files and renamed platform packages, collects desktop installers dynamically, and recovers partial installs", async (t) => {
  const dir = fixture(t);
  const cache = join(dir, "cache");
  const desktopDir = join(dir, "desktop");
  mkdirSync(desktopDir);
  writeFileSync(join(desktopDir, `Ramulus-${version}-mac-arm64.dmg`), "dmg-fixture");

  const name = `@ramulus-ai/host-${platform}`;
  const tarballName = `ramulus-ai-host-${platform}-${version}.tgz`;
  const folder = join(dir, "package");
  function createPackage(pkg, privateArchive = true) {
    writeFileSync(
      join(folder, "package.json"),
      JSON.stringify({ name: pkg, version, private: privateArchive, bin: { "ramulus-host": "./start.mjs" } }),
    );
    execFileSync("tar", ["-czf", tarballName, "package"], { cwd: dir });
  }
  mkdirSync(folder);
  createPackage("@ramulus-ai/host-linux-x64-gnu");
  assert.throws(() => releaseAssets(dir, version, desktopDir), /metadata/);
  createPackage(name, false);
  assert.throws(() => releaseAssets(dir, version, desktopDir), /metadata/);
  createPackage(name);
  assert.throws(() => releaseAssets(dir, version, desktopDir), /Missing/);
  for (const file of [
    "start.mjs",
    "cli/main.mjs",
    "host/main.mjs",
    "host/supervisor.mjs",
    "host/web/index.html",
    "legal/dependencies.txt",
    "runtimes/manifest.json",
    "node_modules/node-pty/package.json",
    "node_modules/better-sqlite3/package.json",
  ]) {
    mkdirSync(join(folder, file, ".."), { recursive: true });
    writeFileSync(join(folder, file), "{}");
  }
  createPackage(name);
  const entries = releaseAssets(dir, version, desktopDir);
  const dmg = entries.find((a) => a.name.endsWith(".dmg"));
  assert.equal(dmg.url, `${downloads}v${version}/Ramulus-${version}-mac-arm64.dmg`);
  const entry = entries.find((a) => a.name.endsWith(".tgz"));
  assert.equal(entry.url, `${downloads}v${version}/ramulus-ai-host-${platform}-${version}.tgz`);
  await fetchAsset(entry, cache, dir);
  const dest = await installHost(entry, name, version, cache);
  rmSync(join(dest, "host/web/index.html"));
  await installHost(entry, name, version, cache);
  assert.equal(readFileSync(join(dest, "host/web/index.html"), "utf8"), "{}");

  if (process.platform === "win32") return;
  const linuxName = "@ramulus-ai/host-linux-arm64-gnu";
  const linuxArchive = `ramulus-ai-host-linux-arm64-gnu-${version}.tgz`;
  writeFileSync(
    join(folder, "package.json"),
    JSON.stringify({
      name: linuxName,
      version,
      private: true,
      bin: { "ramulus-host": "./start.mjs" },
      files: ["bin", "virtual-desktop.mjs", "linux-setup.mjs"],
    }),
  );
  mkdirSync(join(folder, "bin"));
  writeFileSync(join(folder, "bin/ramulus-computer"), "driver", { mode: 0o755 });
  writeFileSync(join(folder, "virtual-desktop.mjs"), "helper");
  writeFileSync(join(folder, "linux-setup.mjs"), "setup");
  execFileSync("tar", ["-czf", linuxArchive, "package"], { cwd: dir });
  const linux = releaseAssets(dir, version).find((a) => a.name === linuxArchive);
  await fetchAsset(linux, cache, dir);
  const installed = await installHost(linux, linuxName, version, cache);
  for (const file of ["bin/ramulus-computer", "virtual-desktop.mjs", "linux-setup.mjs"]) {
    rmSync(join(installed, file));
    await installHost(linux, linuxName, version, cache);
    assert.ok(existsSync(join(installed, file)));
  }
});

test("update selects unified v* releases from channels.json and GitHub fallback while respecting channels", () => {
  const manifest = {
    schema: 1,
    channels: {
      stable: {
        version: "0.2.0",
        tag: "v0.2.0",
        npm: {
          version: "0.2.0",
          distTag: "latest",
          archives: {
            "ramulus-ai": {
              name: "ramulus-ai-0.2.0.tgz",
              size: 10,
              sha256: "a".repeat(64),
              url: `${downloads}v0.2.0/ramulus-ai-0.2.0.tgz`,
            },
          },
        },
      },
      beta: {
        version: "0.3.0-beta.1",
        tag: "v0.3.0-beta.1",
        npm: {
          version: "0.3.0-beta.1",
          distTag: "beta",
          archives: {
            "ramulus-ai": {
              name: "ramulus-ai-0.3.0-beta.1.tgz",
              size: 10,
              sha256: "b".repeat(64),
              url: `${releasesOrigin}v0.3.0-beta.1/ramulus-ai-0.3.0-beta.1.tgz`,
            },
          },
        },
      },
    },
  };
  assert.equal(nextFromChannels(manifest, "0.1.0", "ramulus-ai").version, "0.2.0");
  assert.equal(nextFromChannels(manifest, "0.2.0", "ramulus-ai"), null);
  assert.equal(nextFromChannels(manifest, "0.2.0-beta.2", "ramulus-ai").version, "0.3.0-beta.1");

  function release(v, prefix = "v") {
    const name = `ramulus-ai-${v}.tgz`;
    const tag = `${prefix}${v}`;
    return {
      tag_name: tag,
      immutable: true,
      prerelease: v.includes("-beta."),
      assets: [
        {
          name,
          size: 10,
          digest: `sha256:${"a".repeat(64)}`,
          browser_download_url: `${downloads}${tag}/${name}`,
        },
      ],
    };
  }
  const list = [
    { ...release("9.0.0"), immutable: false },
    { ...release("8.0.0"), draft: true },
    release("0.2.0-beta.9", "npm-v"),
    release("0.2.0-beta.10", "v"),
  ];
  assert.match(nextRelease(list, version, "ramulus-ai").name, /beta\.10/);
  assert.equal(nextRelease(list, "0.1.0", "ramulus-ai"), null);
  list.push(release("0.2.0", "v"));
  assert.equal(nextRelease(list, version, "ramulus-ai").name, "ramulus-ai-0.2.0.tgz");
  assert.equal(nextRelease(list, "0.2.0", "ramulus-ai"), null);
});

test("only the unified launcher and developer tools can enter public npm publishing", () => {
  const workflow = readFileSync(join(import.meta.dirname, "../../../.github/workflows/post-release.yml"), "utf8");
  for (const name of PUBLIC_NPM_PACKAGES) {
    assert.ok(workflow.includes(name), `post-release.yml should verify ${name}`);
  }
  const publishConfig = { access: "public" };
  for (const name of PUBLIC_NPM_PACKAGES) {
    assert.equal(distributionTarget({ name, publishConfig }), "npm");
    assert.throws(() => distributionTarget({ name, private: true }));
  }
  for (const name of ["@ramulus-ai/host", "@ramulus-ai/host-linux-arm64-gnu", "@ramulus-ai/host-darwin-arm64"]) {
    assert.equal(distributionTarget({ name, private: true }), "github");
    assert.throws(() => distributionTarget({ name, publishConfig }));
    assert.throws(() => distributionTarget({ name, publishConfig, private: true }));
  }
  assert.throws(() => distributionTarget({ name: "@ramulus-ai/unknown", publishConfig }));
});
