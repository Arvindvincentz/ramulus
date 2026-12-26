import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import worker from "../infra/releases-worker/worker.mjs";
import {
  buildChannelsManifest,
  PUBLIC_NPM_PACKAGES,
  refreshChecksums,
  sha256File,
  updateMobileChannel,
  validateChannelsManifest,
  writeSha256Sums,
} from "./release-channels.mjs";
import { mergePublication } from "./release-cloudflare.mjs";
import { compatibilityFiles } from "./release-desktop-compat.mjs";
import { planRollout } from "./release-policy.mjs";
import { probeRelease, verifyFeed } from "./release-probe.mjs";
import { probeReader } from "./release-probe-read.mjs";
import { checkRegistryPackage, isAlreadyPublishedConflict, waitForPublishedPackages } from "./release-publish-npm.mjs";

function populateReleaseDir(dir, version, includeDesktop = true) {
  const files = new Map();
  const add = (name, content = `fixture:${name}`) => {
    const full = join(dir, name);
    writeFileSync(full, content);
    files.set(name, full);
  };
  if (includeDesktop) {
    for (const suffix of [
      "-mac-arm64.dmg",
      "-mac-arm64.zip",
      "-mac-x64.zip",
      "-mac-x64.dmg",
      "-win-x64.exe",
      "-linux-x86_64.AppImage",
      "-linux-amd64.deb",
      "-linux-x86_64.rpm",
    ]) {
      add(`Ramulus-${version}${suffix}`);
    }
    add("Ramulus-computer-source.tar.gz");
  }
  for (const target of ["darwin-arm64", "darwin-x64", "win32-x64", "linux-x64-gnu", "linux-arm64-gnu"]) {
    add(`ramulus-ai-host-${target}-${version}.tgz`);
  }
  for (const portable of ["linux-x64", "linux-arm64"]) {
    add(`ramulus-ai-host-${portable}-gnu-${version}.tar.gz`);
  }
  add(`ramulus-ai-${version}.tgz`);
  return files;
}

test("buildChannelsManifest assembles full releases, preserves Desktop on host-npm fast patches, and updates mobile", (t) => {
  const fullDir = mkdtempSync(join(tmpdir(), "channels-full-"));
  const patchDir = mkdtempSync(join(tmpdir(), "channels-patch-"));
  const apkDir = mkdtempSync(join(tmpdir(), "channels-apk-"));
  t.after(() => {
    rmSync(fullDir, { recursive: true, force: true });
    rmSync(patchDir, { recursive: true, force: true });
    rmSync(apkDir, { recursive: true, force: true });
  });

  const fullFiles = populateReleaseDir(fullDir, "0.2.0", true);
  const fullManifest = buildChannelsManifest({
    version: "0.2.0",
    channel: "stable",
    scope: "full",
    summary: "Unified release pipeline",
    signing: { mac: true, win: false },
    desktopHostProtocol: 1,
    filesMap: fullFiles,
  });

  assert.equal(fullManifest.schema, 1);
  assert.equal(fullManifest.channels.stable.tag, "v0.2.0");
  assert.equal(fullManifest.channels.stable.desktop.version, "0.2.0");
  assert.equal(
    fullManifest.channels.stable.desktop.installers["mac-arm64"].url,
    "https://github.com/ramulus-ai/ramulus/releases/download/v0.2.0/Ramulus-0.2.0-mac-arm64.dmg",
  );
  assert.equal(fullManifest.channels.stable.host.version, "0.2.0");
  assert.equal(fullManifest.channels.stable.host.desktopHostProtocol, 1);
  assert.deepEqual(fullManifest.channels.stable.npm.packages, PUBLIC_NPM_PACKAGES);
  assert.equal(fullManifest.channels.stable.npm.distTag, "latest");

  // Fast host-npm patch bumps host + npm to 0.2.1 while retaining Desktop 0.2.0.
  const patchFiles = populateReleaseDir(patchDir, "0.2.1", false);
  const patched = buildChannelsManifest({
    existing: fullManifest,
    version: "0.2.1",
    channel: "stable",
    scope: "host-npm",
    summary: "Fast Host fix",
    desktopHostProtocol: 1,
    filesMap: patchFiles,
  });
  assert.equal(patched.channels.stable.version, "0.2.1");
  assert.equal(patched.channels.stable.desktop.version, "0.2.0");
  assert.equal(patched.channels.stable.host.version, "0.2.1");
  assert.equal(patched.channels.stable.npm.version, "0.2.1");

  // Mobile update attaches Android APK + TestFlight without disturbing Desktop/Host/npm.
  const apkPath = join(apkDir, "Ramulus-0.2.0-android.apk");
  writeFileSync(apkPath, "apk-bytes");
  const withMobile = updateMobileChannel({
    existing: patched,
    version: "0.2.0",
    channel: "stable",
    apkPath,
    testflightUrl: "https://testflight.apple.com/join/example",
  });
  assert.equal(withMobile.channels.stable.mobile.android.version, "0.2.0");
  assert.equal(
    withMobile.channels.stable.mobile.android.apk.url,
    "https://github.com/ramulus-ai/ramulus/releases/download/v0.2.0/Ramulus-0.2.0-android.apk",
  );
  assert.equal(withMobile.channels.stable.mobile.ios.testflightUrl, "https://testflight.apple.com/join/example");
  assert.equal(withMobile.channels.stable.host.version, "0.2.1");
  const policy = {
    schema: 1,
    revision: 3,
    ttlHours: 12,
    rules: [{ mobileSwipeBack: false }],
    disabled: [],
    paused: ["ios"],
  };
  const hosted = { version: "2026.12.23.1", revision: "c".repeat(40) };
  const plan = planRollout(policy, {
    manifest: withMobile,
    channel: "stable",
    percent: 5,
    revision: 4,
    webWorker: `const build = ${JSON.stringify({ remote: true, release: { version: hosted.version, hosted } })};`,
  });
  assert.deepEqual(plan.paused, ["ios"]);
  assert.deepEqual(plan.rules[0], policy.rules[0]);
  assert.equal(plan.rules.at(-1).hostPatch.scope, "all");
  assert.equal(plan.rules.at(-1).hostPatch.version, "0.2.1");
  assert.deepEqual(
    plan.rollouts.map((r) => [r.component, r.version]),
    [
      ["android", "0.2.0"],
      ["ios", "0.2.0"],
      ["cli", "0.2.1"],
      ["web", "2026.12.23.1"],
    ],
  );

  // Channel/version mismatches fail closed.
  assert.throws(() =>
    buildChannelsManifest({
      version: "0.2.0-beta.1",
      channel: "stable",
      scope: "host-npm",
      filesMap: patchFiles,
    }),
  );
  assert.throws(() => validateChannelsManifest({ schema: 2, channels: {} }));

  // SHA256SUMS skips nested .sha256 files and stays deterministic.
  writeFileSync(join(fullDir, "ignored.sha256"), "skip");
  const sumPath = join(fullDir, "SHA256SUMS");
  const count = writeSha256Sums(fullDir, sumPath);
  assert.equal(count, fullFiles.size);
  const sumsText = readFileSync(sumPath, "utf8");
  assert.ok(sumsText.includes("Ramulus-0.2.0-mac-arm64.dmg"));
  assert.ok(!sumsText.includes("ignored.sha256"));
});

test("releases.ramulus.dev Cloudflare Worker serves channels.json, split feeds, and download redirects", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "worker-fixture-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const files = populateReleaseDir(dir, "0.2.0", true);
  const manifest = buildChannelsManifest({
    version: "0.2.0",
    channel: "stable",
    scope: "full",
    filesMap: files,
  });

  const env = {
    RELEASES_KV: {
      async get(key) {
        return key === "channels.json" ? JSON.stringify(manifest) : null;
      },
    },
  };

  const resChannels = await worker.fetch(new Request("https://releases.ramulus.dev/channels.json"), env);
  assert.equal(resChannels.status, 200);
  assert.equal(resChannels.headers.get("access-control-allow-origin"), "*");
  assert.equal((await resChannels.json()).channels.stable.version, "0.2.0");

  const resStable = await worker.fetch(new Request("https://releases.ramulus.dev/stable.json"), env);
  assert.equal(resStable.status, 200);
  assert.equal((await resStable.json()).tag, "v0.2.0");

  const resBeta = await worker.fetch(new Request("https://releases.ramulus.dev/beta.json"), env);
  assert.equal(resBeta.status, 404);

  for (const [channel, path] of [
    ["stable", "/download/"],
    ["beta", "/download/beta/"],
  ]) {
    for (const slash of ["", "/"]) {
      const response = await worker.fetch(new Request(`https://releases.ramulus.dev/download/${channel}${slash}`), env);
      assert.equal(response.status, 302);
      assert.equal(response.headers.get("location"), `https://ramulus.dev${path}`);
    }
  }
  const resMac = await worker.fetch(new Request("https://releases.ramulus.dev/download/stable/mac-arm64"), env);
  assert.equal(resMac.status, 302);
  assert.equal(
    resMac.headers.get("location"),
    "https://github.com/ramulus-ai/ramulus/releases/download/v0.2.0/Ramulus-0.2.0-mac-arm64.dmg",
  );

  const resPortableSha = await worker.fetch(
    new Request("https://releases.ramulus.dev/download/stable/portable-linux-arm64.sha256"),
    env,
  );
  assert.equal(resPortableSha.status, 200);
  assert.equal(
    resPortableSha.headers.get("content-disposition"),
    `attachment; filename="ramulus-ai-host-linux-arm64-gnu-0.2.0.tar.gz.sha256"`,
  );
  assert.match(resPortableSha.headers.get("content-type") ?? "", /^text\/plain/);
  assert.equal(
    await resPortableSha.text(),
    `${manifest.channels.stable.host.portable["linux-arm64"].sha256}  ramulus-ai-host-linux-arm64-gnu-0.2.0.tar.gz\n`,
  );

  const resWinSha = await worker.fetch(new Request("https://releases.ramulus.dev/download/stable/win-x64.sha256"), env);
  assert.equal(resWinSha.status, 200);
  assert.equal(
    await resWinSha.text(),
    `${manifest.channels.stable.desktop.installers["win-x64"].sha256}  Ramulus-0.2.0-win-x64.exe\n`,
  );

  const linux = (url, method = "GET") =>
    worker.fetch(new Request(`https://releases.ramulus.dev/install.sh${url}`, { method }), env);
  const response = await linux("");
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /^text\/plain/);
  const shell = await response.text();
  assert.equal(await (await worker.fetch(new Request("https://ramulus.dev/install.sh"), env)).text(), shell);
  if (process.platform !== "win32") assert.equal(spawnSync("bash", ["-n"], { input: shell }).status, 0);
  for (const arch of ["x64", "arm64"]) {
    const portable = manifest.channels.stable.host.portable[`linux-${arch}`];
    assert.ok(shell.includes(`file=${portable.name} size=${portable.size} digest=${portable.sha256}`));
  }
  assert.ok(shell.indexOf("sha256sum -c") < shell.indexOf("tar -xzf"));
  assert.ok(shell.includes("onboard </dev/tty"));
  assert.equal(await (await linux("", "HEAD")).text(), "");
  assert.equal((await linux("?channel=beta")).status, 503);
  assert.equal((await linux("?channel=nightly")).status, 400);
  for (const replacement of [
    { name: "unexpected.tar.gz" },
    { url: "https://example.invalid/host" },
    { sha256: "invalid" },
    { size: -1 },
    { size: "512" },
  ]) {
    const bad = structuredClone(manifest);
    Object.assign(bad.channels.stable.host.portable["linux-x64"], replacement);
    const rejected = await worker.fetch(new Request("https://releases.ramulus.dev/install.sh"), {
      RELEASES_KV: { get: async () => JSON.stringify(bad) },
    });
    assert.equal(rejected.status, 503);
  }

  const resPs1 = await worker.fetch(new Request("https://releases.ramulus.dev/install.ps1"), env);
  assert.equal(resPs1.status, 200);
  const ps1Text = await resPs1.text();
  assert.match(ps1Text, /\$Channel = "stable"/);
  assert.match(ps1Text, /Get-FileHash -LiteralPath \$dest -Algorithm SHA256/);

  const resPs1Beta = await worker.fetch(new Request("https://releases.ramulus.dev/install.ps1?channel=beta"), env);
  assert.equal(resPs1Beta.status, 200);
  assert.match(await resPs1Beta.text(), /\$Channel = "beta"/);

  const resAsset = await worker.fetch(
    new Request("https://releases.ramulus.dev/v0.2.0/Ramulus-0.2.0-mac-arm64.dmg"),
    env,
  );
  assert.equal(resAsset.status, 302);
  assert.equal(
    resAsset.headers.get("location"),
    "https://github.com/ramulus-ai/ramulus/releases/download/v0.2.0/Ramulus-0.2.0-mac-arm64.dmg",
  );
});

test("release-publish-npm detects idempotent conflicts and polls npm async processing until OIDC attestations appear", async () => {
  assert.equal(isAlreadyPublishedConflict("npm error code EPUBLISHCONFLICT"), true);
  assert.equal(
    isAlreadyPublishedConflict(
      "npm error 403 You cannot publish over the previously published versions: 0.1.1-beta.1.",
    ),
    true,
  );
  assert.equal(isAlreadyPublishedConflict("npm error code ENEEDAUTH"), false);
  assert.equal(isAlreadyPublishedConflict("npm error 403 Forbidden - permission denied"), false);

  const jsonResponse = (body, status = 200) => ({
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return body;
    },
  });

  // Single-package validation covers 404, async lag, dist-tag lag, missing attestation, and ready state.
  assert.deepEqual(
    await checkRegistryPackage({
      pkg: "ramulus-ai",
      version: "0.1.1-beta.1",
      distTag: "beta",
      fetchImpl: async () => jsonResponse({}, 404),
    }),
    { ok: false, exists: false, reason: "HTTP 404" },
  );
  assert.deepEqual(
    await checkRegistryPackage({
      pkg: "ramulus-ai",
      version: "0.1.1-beta.1",
      distTag: "beta",
      fetchImpl: async () => jsonResponse({ "dist-tags": { beta: "0.1.0-beta.4" }, versions: { "0.1.0-beta.4": {} } }),
    }),
    { ok: false, exists: false, reason: "version not yet visible" },
  );
  assert.deepEqual(
    await checkRegistryPackage({
      pkg: "ramulus-ai",
      version: "0.1.1-beta.1",
      distTag: "beta",
      fetchImpl: async () => jsonResponse({ "dist-tags": { beta: "0.1.0-beta.4" }, versions: { "0.1.1-beta.1": {} } }),
    }),
    { ok: false, exists: true, reason: "dist-tags.beta=0.1.0-beta.4" },
  );
  assert.deepEqual(
    await checkRegistryPackage({
      pkg: "ramulus-ai",
      version: "0.1.1-beta.1",
      distTag: "beta",
      fetchImpl: async () => jsonResponse({ "dist-tags": { beta: "0.1.1-beta.1" }, versions: { "0.1.1-beta.1": {} } }),
    }),
    { ok: false, exists: true, reason: "missing OIDC attestation URL" },
  );

  // Polling handles staggered async completion and stops querying packages once verified.
  let clock = 1_000;
  const calls = new Map();
  const fetchStaggered = async (url) => {
    const pkg = decodeURIComponent(new URL(url).pathname.slice(1));
    const count = (calls.get(pkg) ?? 0) + 1;
    calls.set(pkg, count);
    const readyAt = pkg === "ramulus-ai" ? 3 : 1;
    if (count < readyAt) {
      return jsonResponse({ "dist-tags": { beta: "0.1.0-beta.4" }, versions: {} });
    }
    return jsonResponse({
      "dist-tags": { beta: "0.1.1-beta.1" },
      versions: {
        "0.1.1-beta.1": {
          dist: {
            attestations: {
              url: `https://registry.npmjs.org/-/npm/v1/attestations/${encodeURIComponent(pkg)}@0.1.1-beta.1`,
            },
          },
        },
      },
    });
  };
  const logs = [];
  const verified = await waitForPublishedPackages({
    packages: ["ramulus-ai", "@ramulus-ai/sdk"],
    version: "0.1.1-beta.1",
    distTag: "beta",
    timeoutMs: 60_000,
    intervalMs: 10_000,
    fetchImpl: fetchStaggered,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
    log: (line) => logs.push(line),
  });
  assert.equal(verified.size, 2);
  assert.equal(calls.get("@ramulus-ai/sdk"), 1);
  assert.equal(calls.get("ramulus-ai"), 3);
  assert.ok(logs.some((line) => line.includes("Waiting for npm async processing (1/2 live")));

  // Timeout fails clearly with the pending package names and last reasons.
  let timeoutClock = 0;
  await assert.rejects(
    () =>
      waitForPublishedPackages({
        packages: ["ramulus-ai"],
        version: "0.1.1-beta.1",
        distTag: "beta",
        timeoutMs: 15_000,
        intervalMs: 10_000,
        fetchImpl: async () => jsonResponse({ "dist-tags": {}, versions: {} }),
        now: () => timeoutClock,
        sleep: async (ms) => {
          timeoutClock += ms;
        },
        log: () => {},
      }),
    /Timed out waiting for npm packages.*ramulus-ai \(version not yet visible\)/,
  );
});

function publicationFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "release-check-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  function build(version, existing, scope = "full") {
    return buildChannelsManifest({
      existing,
      channel: version.includes("-beta.") ? "beta" : "stable",
      version,
      scope,
      buildSha: "c".repeat(40),
      filesMap: populateReleaseDir(dir, version, scope === "full"),
    });
  }
  return { dir, build };
}

test("downloads bind primary and fallback URLs to the component tag and target", (t) => {
  const { dir, build } = publicationFixture(t);
  const apkPath = join(dir, "Ramulus-1.0.0-android.apk");
  writeFileSync(apkPath, "apk");
  const index = updateMobileChannel({
    existing: build("1.0.1", build("1.0.0"), "host-npm"),
    channel: "stable",
    version: "1.0.0",
    apkPath,
  });
  const { desktop, host, mobile } = index.channels.stable;
  for (const asset of [
    desktop.installers["mac-arm64"],
    desktop.linuxDriverSource,
    host.targets["win32-x64"],
    host.portable["linux-arm64"],
    mobile.android.apk,
  ]) {
    const original = asset.url;
    asset.url = original.replace(/\/v1\.0\.\d\//, "/v1.0.2-beta.1/");
    assert.throws(() => validateChannelsManifest(index), /identity/);
    asset.fallbackUrl = asset.url;
    asset.url = original;
    assert.throws(() => validateChannelsManifest(index), /identity/);
    delete asset.fallbackUrl;
  }
  desktop.installers["mac-x64"] = desktop.installers["mac-arm64"];
  assert.throws(() => validateChannelsManifest(index), /identity/);
});

test("replaying a Beta snapshot cannot roll back Stable or overwrite a newer component", (t) => {
  const { build } = publicationFixture(t);
  const original = build("1.0.0");
  const beta = build("1.0.1-beta.1", original);
  const current = build("1.0.1", beta);
  const merged = mergePublication(current, beta, "v1.0.1-beta.1");
  assert.deepEqual(merged, current);
  const stalePatch = build("1.0.2", original, "host-npm");
  const newer = mergePublication(current, stalePatch, "v1.0.2");
  assert.equal(newer.channels.stable.desktop.version, "1.0.1");
  assert.equal(newer.channels.stable.host.version, "1.0.2");
  assert.deepEqual(newer.channels.beta, current.channels.beta);
  assert.throws(() => mergePublication(current, original, "v1.0.0"), /Refusing/);
  assert.throws(() => mergePublication(current, beta, "v1.0.1"), /tag/);
  assert.throws(() => mergePublication(null, current, "v1.0.1"), /schema/);
});

test("Host-only compatibility includes feeds, actual updater packages and sidecars for the right channel", (t) => {
  const { build } = publicationFixture(t);
  const stable = build("1.0.0").channels.stable.desktop;
  const files = compatibilityFiles(stable, "stable");
  assert.equal(files.length, 11);
  assert.ok(files.includes("Ramulus-computer-source.tar.gz"));
  for (const file of Object.values(stable.updates)) {
    assert.ok(files.includes(file.name));
    if (!file.name.endsWith(".AppImage")) assert.ok(files.includes(`${file.name}.blockmap`));
  }
  assert.throws(() => compatibilityFiles(stable, "beta"));
  const beta = build("1.0.1-beta.2").channels.beta.desktop;
  assert.deepEqual(
    compatibilityFiles(beta, "beta").filter((name) => name.endsWith(".yml")),
    ["beta.yml", "beta-linux.yml", "beta-mac.yml"],
  );
});

test("mobile attachment refreshes the draft digest even when only TestFlight changed", (t) => {
  const { dir } = publicationFixture(t);
  const previous = join(dir, "previous");
  const manifest = join(dir, "channels.json");
  const sums = join(dir, "SHA256SUMS");
  const apk = join(dir, "Ramulus-1.0.0-android.apk");
  writeFileSync(apk, "signed");
  writeFileSync(manifest, "new");
  writeFileSync(previous, `${"a".repeat(64)}  channels.json\n${"b".repeat(64)}  installer.zip\n`);
  refreshChecksums(previous, dir);
  const first = readFileSync(sums, "utf8");
  assert.equal(first, `${sha256File(manifest)}  channels.json\n${"b".repeat(64)}  installer.zip\n`);
  refreshChecksums(previous, dir, apk);
  assert.ok(readFileSync(sums, "utf8").includes(`${sha256File(apk)}  Ramulus-1.0.0-android.apk`));
  writeFileSync(previous, `${first}${first}`);
  assert.throws(() => refreshChecksums(previous, dir), /Malformed/);
});

test("release health retries only the failed GET and still rejects an unexpected published tag", async (t) => {
  const manifest = publicationFixture(t).build("1.0.0");
  const waits = [];
  const calls = [];
  const busy = new Response("busy", { status: 503, headers: { "retry-after": "0" } });
  const request = (url, options) => {
    calls.push({ url, options });
    if (calls.length === 1) return busy;
    if (calls.length === 2) throw new DOMException("timeout", "TimeoutError");
    return Response.json(manifest);
  };
  await assert.rejects(
    probeRelease("stable", "v1.0.1", request, (ms) => waits.push(ms)),
    /Unexpected published tag/,
  );
  assert.equal(busy.bodyUsed, true);
  assert.deepEqual(waits, [1000, 2000]);
  assert.equal(calls.length, 3);
  assert.ok(calls.every(({ url, options }) => url === calls[0].url && options.redirect === "error"));
  assert.equal(new Set(calls.map(({ options }) => options.signal)).size, 3);
});

test("public reads bound per-object and total retries and never cut short an upstream deadline", async () => {
  const waits = [];
  const wait = (ms) => waits.push(ms);
  const busy = probeReader(() => new Response(null, { status: 502 }), wait);
  for (const name of ["first", "second", "third"]) await assert.rejects(busy(name), /HTTP 502/);
  assert.deepEqual(waits, [1000, 2000, 1000]);
  waits.length = 0;
  for (const [status, after] of [
    [503, "61"],
    [504, "unknown"],
    [429, "60"],
  ]) {
    const read = probeReader(() => new Response(null, { status, headers: { "retry-after": after } }), wait);
    await assert.rejects(read("index"), new RegExp(`HTTP ${status}`));
  }
  const redirect = probeReader(() => Response.redirect("https://example.org/", 302), wait);
  assert.equal((await redirect("installer", { redirect: "manual" })).status, 302);
  assert.deepEqual(waits, []);
});

test("published update metadata must contain all platforms and match what the Desktop provider reads", async (t) => {
  const { build } = publicationFixture(t);
  const manifest = build("1.0.0");
  const desktop = manifest.channels.stable.desktop;
  const files = Object.values(desktop.updates)
    .filter((asset) => asset.name.endsWith(".zip"))
    .map((asset) => ({ url: asset.name, size: asset.size, sha512: asset.sha512 }));
  const feed = { version: "1.0.0", files };
  assert.equal(verifyFeed(desktop, "-mac", feed).length, 2);
  assert.throws(() => verifyFeed(desktop, "-mac", { ...feed, files: files.slice(1) }));
  assert.throws(() => verifyFeed(desktop, "-mac", { ...feed, files: [files[0], files[0]] }));
  files[0].sha512 = "wrong";
  assert.throws(() => verifyFeed(desktop, "-mac", feed));
  const index = async () => Response.json(manifest);
  await assert.rejects(() => probeRelease("stable", "v1.0.1", index), /Unexpected published tag/);
  delete manifest.channels.stable.host.targets["win32-x64"];
  await assert.rejects(() => probeRelease("stable", undefined, index), /Incomplete/);
  desktop.updates["win32-x64"].sha512 = "bad";
  assert.throws(() => validateChannelsManifest(manifest), /identity/);
  delete desktop.updates["win32-x64"];
  assert.throws(() => validateChannelsManifest(manifest), /Desktop update/);
});
