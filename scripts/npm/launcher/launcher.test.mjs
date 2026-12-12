import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { target } from "../host/start.mjs";
import { distributionTarget, releaseAssets } from "../pack.mjs";
import { downloads, fetchAsset, installHost, validateAsset } from "./assets.mjs";
import { nextRelease } from "./update.mjs";

const version = "0.1.0-beta.2";
const platform = "darwin-arm64";
const manifest = join(import.meta.dirname, "../desktop-assets.json");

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
      env: { HOME: dir, USERPROFILE: dir, LANG: "en_US.UTF-8", TEST_STATUS: JSON.stringify(state) },
    });
  }
  assert.match(run({}), /ramulus-ai --port 14317 serve/);
  assert.match(run({}, ["--port", "15317", "doctor"]), /ramulus-ai --port 15317 serve/);
  assert.equal(existsSync(join(dir, ".ramulus-ai")), false);
  assert.match(run({ state: "unconfirmed" }), /service diagnosis/);
  assert.match(run({ startup: "suppressed" }), /service diagnosis/);
  assert.match(run({ diagnostics: { issue: "port_conflict_foreign" } }), /service diagnosis/);
  assert.match(run({}, ["doctor", "--json"]), /service diagnosis/);
});

function asset(text) {
  const name = "ramulus-ai-0.1.0-beta.2.tgz";
  return {
    name,
    size: Buffer.byteLength(text),
    sha256: createHash("sha256").update(text).digest("hex"),
    url: `${downloads}npm-v${version}/${name}`,
  };
}

test("accepts only pinned release assets and canonical filenames", () => {
  const item = asset("content");
  for (const data of [
    { name: "../app" },
    { url: item.url.replace("ramulus-ai/", "someone/") },
    { url: `${item.url}?other` },
    { sha256: "abc" },
    { size: 0 },
  ]) {
    assert.throws(() => validateAsset({ ...item, ...data }));
  }
  for (const installer of JSON.parse(readFileSync(manifest, "utf8"))) validateAsset(installer);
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

test("rejects missing files and renamed platform packages, recovers a partial installation", async (t) => {
  const dir = fixture(t);
  const cache = join(dir, "cache");
  const name = `@ramulus-ai/host-${platform}`;
  const tarball = join(dir, `ramulus-ai-host-${platform}-${version}.tgz`);
  const folder = join(dir, "package");
  function createPackage(pkg, privateArchive = true) {
    writeFileSync(
      join(folder, "package.json"),
      JSON.stringify({ name: pkg, version, private: privateArchive, bin: { "ramulus-host": "./start.mjs" } }),
    );
    execFileSync("tar", ["-czf", tarball, "package"], { cwd: dir });
  }
  mkdirSync(folder);
  createPackage("@ramulus-ai/host-linux-x64-gnu");
  assert.throws(() => releaseAssets(dir, version, manifest), /metadata/);
  createPackage(name, false);
  assert.throws(() => releaseAssets(dir, version, manifest), /metadata/);
  createPackage(name);
  assert.throws(() => releaseAssets(dir, version, manifest), /Missing/);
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
  const entry = releaseAssets(dir, version, manifest).find((a) => a.name.endsWith(".tgz"));
  await fetchAsset(entry, cache, dir);
  const dest = await installHost(entry, name, version, cache);
  rmSync(join(dest, "host/web/index.html"));
  await installHost(entry, name, version, cache);
  assert.equal(readFileSync(join(dest, "host/web/index.html"), "utf8"), "{}");
});

test("update respects the installed channel, immutable releases and numeric versions", () => {
  function release(v) {
    const name = `ramulus-ai-${v}.tgz`;
    const tag = `npm-v${v}`;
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
    release("0.1.0-beta.9"),
    release("0.1.0-beta.10"),
  ];
  assert.match(nextRelease(list, version, "ramulus-ai").name, /beta\.10/);
  assert.equal(nextRelease(list, "0.0.1", "ramulus-ai"), null);
  list.push(release("0.1.0"));
  assert.equal(nextRelease(list, version, "ramulus-ai").name, "ramulus-ai-0.1.0.tgz");
  assert.equal(nextRelease(list, "0.1.0", "ramulus-ai"), null);
});

test("only the unified launcher and developer tools can enter npm staging", () => {
  const workflow = readFileSync(join(import.meta.dirname, "../../../.github/workflows/npm-stage.yml"), "utf8");
  const names = [...workflow.matchAll(/^ {10}- "?([\w@/-]+)"?$/gm)].map((match) => match[1]);
  assert.deepEqual(names, [
    "ramulus-ai",
    "@ramulus-ai/sdk",
    "@ramulus-ai/relay",
    "@ramulus-ai/plugin-sdk",
    "@ramulus-ai/create-plugin",
  ]);
  const publishConfig = { access: "public" };
  for (const name of names) {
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
