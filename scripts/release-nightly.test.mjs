import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { deflateRawSync } from "node:zlib";
import {
  assetUrl,
  buildKey,
  expectedAssets,
  feeds,
  indexKey,
  nightlyAppId,
  nightlyOrigin,
  validateManifest,
} from "../infra/releases-worker/nightly.mjs";
import { githubDownloads } from "../infra/releases-worker/nightly-github.mjs";
import webWorker from "../infra/releases-worker/nightly-web.mjs";
import { hostedNightlyOrigin, webRequired } from "../infra/releases-worker/nightly-web-assets.mjs";
import worker from "../infra/releases-worker/worker.mjs";
import {
  allocate,
  assemble,
  distribute,
  prune,
  selectNightlyVersion,
  verifyBuild,
  withdraw,
} from "./release-nightly.mjs";
import { alreadyVerified, buildSequence, requireTrustedRun } from "./release-nightly-cli.mjs";
import { githubStore } from "./release-nightly-github.mjs";
import { checkPublicNightly, probePublicNightly } from "./release-nightly-probe.mjs";
import { fingerprint, json, localStore, sha256 } from "./release-nightly-store.mjs";
import { releaseVersion } from "./release-version.mjs";

const epoch = Date.parse("2026-12-20T20:12:00.000Z");
const date = (days) => new Date(epoch + days * 86400000);
const options = (days = 0) => ({ now: date(days), isAncestor: (older, newer) => older < newer });
const encode = (n) => n.toString(16).padStart(40, "0");
const request = (n) => ({
  tags: ["v0.1.1"],
  sha: encode(n),
  packagingRunId: 100 + n,
  packagingAttempt: 1,
  ...options(n),
});

async function saveAndroidEvidence(inputs, info) {
  const folder = join(inputs, "ramulus-android-nightly");
  const name = `Ramulus-Nightly-${info.version}-android.apk`;
  await writeFile(join(folder, "SHA256SUMS"), `${sha256(await readFile(join(folder, name)))}  ${name}\n`);
  await writeFile(join(folder, "signing-status.txt"), info.signing.android ? "signing=signed\n" : "signing=unsigned\n");
  await writeFile(
    join(folder, "certificate-sha256.txt"),
    info.signing.android ? `${"f".repeat(64)}\n` : "not-applicable\n",
  );
}

async function createRemoteWeb(inputs, info) {
  const root = join(inputs, "ramulus-web-nightly");
  const asset = `/assets/app-${info.sha}.js`;
  const id = info.sha.slice(-20);
  const sw = {
    id,
    remote: true,
    release: {
      channel: "nightly",
      revision: info.sha,
      version: info.version,
      summary: info.summary,
      builtAt: info.builtAt,
      important: info.summary.startsWith("[important] "),
    },
    assets: [asset],
    entry: [asset],
    offline: [],
    warm: { shared: [], i18n: {} },
    manifestPath: "/manifest-nightly.webmanifest",
  };
  const data = {
    "sw.js": `const build = ${JSON.stringify(sw)};`,
    "index.html": `<meta name="ramulus-web-mode" content="remote"><meta name="ramulus-shell" content="${id}"><link rel="manifest" href="/manifest-nightly.webmanifest"><script src="${asset}"></script>`,
    "manifest-nightly.webmanifest": JSON.stringify({ id: "/?distribution=nightly", name: "Ramulus Nightly" }),
  };
  await mkdir(join(root, "assets"), { recursive: true });
  await mkdir(join(root, "legal"), { recursive: true });
  for (const file of [...webRequired, asset.slice(1)]) await writeFile(join(root, file), data[file] ?? `data:${file}`);
}

test("public probe waits for an older index but never accepts a stale or mismatched receipt", async (t) => {
  const { build, get, bucket } = await fixture(t);
  const first = await build(1, { hostedWeb: true });
  await first.publish();
  const previous = await (await get(`${nightlyOrigin}manifest.json`)).text();
  const next = await (await build(2, { hostedWeb: true })).publish();
  const waits = [];
  const wait = (ms) => waits.push(ms);
  let manifestReads = 0;
  const transport = (url, init) => {
    if (url === `${nightlyOrigin}manifest.json` && ++manifestReads <= 5) return new Response(previous);
    if (new URL(url).origin === hostedNightlyOrigin)
      return webWorker.fetch(new Request(url, init), { NIGHTLY_STORE: bucket });
    return get(url, init);
  };
  await probePublicNightly(next, transport, wait);
  assert.equal(manifestReads, 7);
  assert.equal(waits.length, 5);
  waits.length = 0;
  await assert.rejects(
    probePublicNightly(next, () => new Response(previous), wait),
    /still points/,
  );
  assert.equal(
    waits.reduce((n, ms) => n + ms, 0),
    180_000,
  );
  waits.length = 0;
  await assert.rejects(probePublicNightly({ ...next, digest: "0".repeat(64) }, transport, wait), /no longer matches/);
  assert.equal(waits.length, 4);
});

test("public probe respects Worker backoff and resumes the same range without replaying earlier reads", async (t) => {
  const { build, get, bucket } = await fixture(t);
  const receipt = await (await build(1, { hostedWeb: true })).publish();
  const waits = [];
  const ranges = [];
  let manifests = 0;
  const busy = new Response("busy", { status: 503, headers: { "retry-after": "60" } });
  const transport = (url, init) => {
    if (url === `${nightlyOrigin}manifest.json`) manifests++;
    if (init.headers?.range && ranges.length < 2) {
      ranges.push([url, init]);
      if (ranges.length === 1) return busy;
    }
    if (new URL(url).origin === hostedNightlyOrigin)
      return webWorker.fetch(new Request(url, init), { NIGHTLY_STORE: bucket });
    return get(url, init);
  };
  await probePublicNightly(receipt, transport, (ms) => waits.push(ms));
  assert.deepEqual(waits, [60_000]);
  assert.equal(busy.bodyUsed, true);
  assert.equal(manifests, 2);
  assert.equal(ranges[0][0], ranges[1][0]);
  assert.notEqual(ranges[0][1].signal, ranges[1][1].signal);
  for (const [, init] of ranges) {
    assert.equal(init.headers.range, "bytes=0-0");
    assert.equal(init.redirect, "error");
    assert.equal(init.cache, "no-store");
  }
});

test("Nightly propagation retries cannot bypass a long server backoff", async () => {
  let reads = 0;
  const request = () => {
    reads++;
    return new Response(null, { status: 503, headers: { "retry-after": "120" } });
  };
  await assert.rejects(probePublicNightly({}, request, assert.fail), /HTTP 503/);
  assert.equal(reads, 1);
});

test("Nightly shares a verified pointer for hosted Web, downloads and rollback", async (t) => {
  const { build, root, store, get, bucket } = await fixture(t);
  const { RAMULUS_URLS } = await import("../packages/core/src/official-urls.ts");
  const site = (path, init) =>
    webWorker.fetch(new Request(new URL(path, RAMULUS_URLS.webAppNightly), init), { NIGHTLY_STORE: bucket });
  const transport = (url, init) => (new URL(url).origin === hostedNightlyOrigin ? site(url, init) : get(url, init));
  assert.equal(RAMULUS_URLS.webAppNightly, hostedNightlyOrigin);
  assert.equal(RAMULUS_URLS.downloadNightly, nightlyOrigin);
  assert.equal((await get(RAMULUS_URLS.downloadStable)).headers.get("location"), RAMULUS_URLS.download);
  const first = await build(1, { hostedWeb: true });
  assert.equal((await site("/")).status, 503);
  const receipt = await first.publish();
  await checkPublicNightly(receipt, transport);
  const { parseNightlyManifest } = await import("../apps/desktop/src/main/nightly-updates.ts");
  assert.equal(parseNightlyManifest(first.manifest).version, first.version);
  await assert.rejects(
    checkPublicNightly(receipt, (url, init) =>
      url.endsWith(".blockmap") ? new Response(null, { status: 404 }) : transport(url, init),
    ),
    /HTTP 404/,
  );
  assert.equal((await site("/sw.js")).headers.get("cache-control"), "no-store");
  for (const path of ["/", "/s/share", "/pair", "/invite", "/auth/callback", "/auth/device", "/demo"]) {
    const entry = await site(path);
    assert.equal(entry.status, 200);
    assert.equal(entry.headers.get("content-type"), "text/html; charset=utf-8");
    assert.equal(entry.headers.get("x-robots-tag"), "noindex, nofollow, nosnippet");
    assert.equal(entry.headers.get("referrer-policy"), "no-referrer");
  }
  const robots = await site("/robots.txt");
  assert.match(robots.headers.get("content-type"), /^text\/plain/);
  assert.equal(await robots.text(), "User-agent: *\nAllow: /\n");
  assert.equal((await site("/robots.txt", { method: "HEAD" })).body, null);
  for (const path of [
    "/api/snapshot",
    "/assets/unavailable.js",
    "/manifest.webmanifest",
    "/fixtures.html",
    "/v1/sync/vault",
  ]) {
    assert.equal((await site(path)).status, 404);
  }
  assert.equal((await site("/", { method: "POST" })).status, 405);
  const second = await build(2, { hostedWeb: true });
  const oldChunk = `/assets/app-${first.info.sha}.js`;
  const newChunk = `/assets/app-${second.info.sha}.js`;
  assert.equal((await site(newChunk)).status, 404);
  const next = await second.publish();
  await checkPublicNightly(next, transport);
  await assert.rejects(checkPublicNightly(receipt, transport), /manifest/);
  await assert.rejects(
    checkPublicNightly(next, (url, init) =>
      url.endsWith("/sw.js") ? new Response(null, { status: 404 }) : transport(url, init),
    ),
    /HTTP 404/,
  );
  assert.equal(await (await site(oldChunk)).text(), `data:${oldChunk.slice(1)}`);
  assert.equal((await site(newChunk, { method: "HEAD" })).status, 200);
  await withdraw(store, second.version);
  assert.equal((await site(newChunk)).status, 404);
  await checkPublicNightly(receipt, transport);
  const archive = join(root, buildKey(first.version, "web.tar"));
  const raw = await readFile(archive);
  raw[512] ^= 1;
  await writeFile(archive, raw);
  assert.equal((await site("/")).status, 503);
  const index = join(first.dir, "web-assets.json");
  await writeFile(index, "{}");
  await assert.rejects(verifyBuild(first.dir, first.info), /Web resource index/);
});

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "nightly-builds-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = await localStore(root);
  async function build(n, extra = {}) {
    const run = { ...request(n), ...extra };
    const version = await allocate(store, run);
    const info = {
      ...run,
      version,
      summary: "Check <new> UI & updates",
      builtAt: run.now.toISOString(),
      regressionRunId: 200 + n,
      regressionAttempt: 2,
      desktopHostProtocol: 1,
      signing: { mac: true, win: false, android: true },
      standalone: true,
      android: true,
    };
    const inputs = join(root, version, "inputs");
    const dir = join(root, version, "final");
    await mkdir(dir, { recursive: true });
    const entries = new Map();
    for (const { name, kind, target } of expectedAssets(info).values()) {
      let folder;
      if (kind === "host") folder = `ramulus-host-${target}`;
      else if (kind === "android") folder = "ramulus-android-nightly";
      else if (name === "Ramulus-computer-source.tar.gz") folder = "ramulus-desktop-linux-x64-nightly";
      else if (kind === "desktop" || name.endsWith(".blockmap"))
        folder = `ramulus-desktop-${target.replace("darwin", "mac").replace("win32", "win").replace("-gnu", "")}-nightly`;
      else continue;
      await mkdir(join(inputs, folder), { recursive: true });
      const file = join(inputs, folder, name);
      let data = Buffer.from(`artifact ${name}`);
      if (name.endsWith(".AppImage")) {
        const map = deflateRawSync(JSON.stringify({ files: [] }));
        const end = Buffer.alloc(4);
        end.writeUInt32BE(map.length);
        data = Buffer.concat([data, Buffer.alloc(128), map, end]);
      }
      await writeFile(file, data);
      await writeFile(`${file}.sha256`, `${sha256(data)}  ${name}\n`);
      entries.set(name, { url: assetUrl(version, name), ...(await fingerprint(file)) });
    }
    for (const [name, targets] of Object.entries(feeds)) {
      const files = targets.map((suffix) => entries.get(`Ramulus-Nightly-${version}-${suffix}`));
      await writeFile(
        join(dir, name),
        json({
          version,
          buildSha: info.sha,
          releaseName: `Ramulus Nightly ${version}`,
          ramulusSummary: info.summary,
          builtAt: info.builtAt,
          channel: "nightly",
          appId: nightlyAppId,
          files,
          path: files[0].url,
          sha512: files[0].sha512,
        }),
      );
    }
    if (info.hostedWeb) await createRemoteWeb(inputs, info);
    await saveAndroidEvidence(inputs, info);
    const manifest = await assemble(inputs, dir, info, { rehearsal: run.rehearsal });
    return {
      info,
      version,
      manifest,
      inputs,
      dir,
      publish: (backend = store) => distribute(backend, dir, info, options(n)),
    };
  }
  const bucket = {
    async get(key, { range } = {}) {
      const path = join(root, key);
      let data;
      try {
        data = await readFile(path);
      } catch (e) {
        if (e.code === "ENOENT") return null;
        throw e;
      }
      return {
        size: data.length,
        json: () => JSON.parse(data.toString()),
        arrayBuffer: () =>
          Uint8Array.from(range ? data.subarray(range.offset, range.offset + range.length) : data).buffer,
        body: range ? data.subarray(range.offset, range.offset + range.length) : data,
        customMetadata: { sha256: sha256(data) },
      };
    },
    head(key) {
      return this.get(key);
    },
  };
  const get = (path, init = {}) =>
    worker.fetch(new Request(new URL(path, nightlyOrigin), init), { NIGHTLY_STORE: bucket });
  return { store, root, build, get, bucket };
}

test("cold Workers reuse only index-authorized, digest-verified metadata across GitHub throttling", async (t) => {
  const { bucket, store, build } = await fixture(t);
  const one = await build(1, { hostedWeb: true });
  const receipt = await one.publish();
  const entries = new Map();
  const tasks = [];
  const ctx = { waitUntil: (promise) => tasks.push(promise) };
  const original = globalThis.caches;
  t.after(() => {
    if (original) globalThis.caches = original;
    else delete globalThis.caches;
  });
  globalThis.caches = {
    default: {
      match: async (key) => entries.get(key)?.clone(),
      put: async (key, response) => entries.set(key, response),
    },
  };
  let throttled = false;
  let reads = 0;
  const env = {
    NIGHTLY_STORE: {
      async get(key, options) {
        if (key === indexKey) return bucket.get(key);
        reads++;
        if (throttled) throw Error("upstream throttled");
        return bucket.get(key, options);
      },
    },
  };
  const download = (name) => worker.fetch(new Request(nightlyOrigin + name), env, ctx);
  const site = async (instance) => {
    const mod = await import(`../infra/releases-worker/nightly-web.mjs?isolate=${instance}`);
    return mod.default.fetch(new Request(hostedNightlyOrigin), env, ctx);
  };
  const html = await (await site(1)).text();
  assert.match(html, /ramulus-shell/);
  const feed = await (await download("nightly.yml")).text();
  assert.equal(JSON.parse(feed).version, one.version);
  await Promise.all(tasks);
  assert.equal(entries.size, 5);
  const count = reads;
  throttled = true;
  const warm = await site(2);
  assert.equal(warm.headers.get("cache-control"), "no-store");
  assert.equal(await warm.text(), html);
  assert.equal(await (await download("nightly.yml")).text(), feed);
  assert.equal(reads, count);
  // Invalid cached bytes must never be served, even when the upstream cannot repair them.
  const manifestKey = new URL(`/.nightly-cache/${receipt.digest}`, nightlyOrigin).href;
  entries.set(manifestKey, new Response("corrupt"));
  assert.equal((await download("manifest.json")).status, 503);
  throttled = false;
  assert.equal((await (await download("manifest.json")).json()).version, one.version);
  await Promise.all(tasks);
  assert.equal(sha256(Buffer.from(await entries.get(manifestKey).clone().arrayBuffer())), receipt.digest);
  await withdraw(store, one.version, date(2));
  assert.equal((await site(3)).status, 503);
  assert.equal((await download("nightly.yml")).status, 404);
  assert.equal((await download("manifest.json")).status, 404);
});

test("Nightly target follows published stable or open beta without widening the official tag parser", () => {
  assert.equal(selectNightlyVersion(["v0.1.1", "v0.1.2-beta.1"], 138), "0.1.2-nightly.138");
  assert.equal(selectNightlyVersion(["v0.1.2", "v0.1.2-nightly.138"], 139), "0.1.3-nightly.139");
  assert.throws(() => releaseVersion("v0.1.2-nightly.9"));
  for (const bad of [0, -1, 0.1, 1e9, "01"]) assert.throws(() => selectNightlyVersion([], bad));
});

test("concurrent reservations, lost allocation receipts, duplicates and rebuilds keep distinct numbers", async (t) => {
  const { store } = await fixture(t);
  const lost = {
    ...store,
    async writeIndex(...args) {
      if (await store.writeIndex(...args)) throw new Error("timeout");
      return false;
    },
  };
  const [a, b] = await Promise.all([allocate(lost, request(1)), allocate(store, request(2))]);
  assert.notEqual(a, b);
  assert.equal(await allocate(store, request(1)), a);
  assert.equal(await allocate(store, { ...request(1), packagingRunId: 999 }), null);
  assert.equal(await allocate(store, { ...request(1), packagingAttempt: 2, rebuild: true }), "0.1.2-nightly.3");
});

test("same-commit repacks require an explicit current version and cannot replay after withdrawal", async (t) => {
  const { store, build } = await fixture(t);
  const first = await build(1);
  await first.publish();
  const sha = first.info.sha;
  assert.equal(await allocate(store, { ...request(2), sha, rebuild: true }), null);
  const replacement = { sha, rebuild: true, replaceVersion: first.version };
  const next = await build(3, replacement);
  const competing = await build(4, replacement);
  await next.publish();
  await assert.rejects(competing.publish(), /superseded/);
  assert.equal((await store.readIndex()).index.history[0].version, next.version);
  await assert.rejects(allocate(store, { ...request(5), ...replacement }), /current/);
  await withdraw(store, next.version);
  await assert.rejects(allocate(store, { ...request(6), ...replacement }), /withdrawn/);
  await assert.rejects(competing.publish(), /withdrawn/);
});

test("rehearsals, partial targets, invalid feeds and unauthorized bytes never reach the current pointer", async (t) => {
  const { store, build, get } = await fixture(t);
  const rehearsal = await build(1, { rehearsal: true });
  const unsigned = { ...rehearsal.info, signing: { mac: false, win: false, android: false } };
  await assert.rejects(assemble(rehearsal.inputs, rehearsal.dir, unsigned, { rehearsal: true }), /Android artifact/);
  await saveAndroidEvidence(rehearsal.inputs, unsigned);
  await assemble(rehearsal.inputs, rehearsal.dir, unsigned, { rehearsal: true });
  await verifyBuild(rehearsal.dir, unsigned, { rehearsal: true });
  await assert.rejects(rehearsal.publish(), /unsigned/);
  const release = await build(2);
  const { manifest, dir } = release;
  for (const change of [
    { channel: "beta" },
    { appId: "dev.ramulus.desktop" },
    { assets: manifest.assets.slice(1) },
    { assets: [...manifest.assets, manifest.assets[0]] },
    { assets: [{ ...manifest.assets[0], url: "https://example.com" }, ...manifest.assets.slice(1)] },
  ])
    assert.throws(() => validateManifest({ ...manifest, ...change }));
  const feed = join(dir, "nightly.yml");
  const original = await readFile(feed);
  await writeFile(feed, json({ ...JSON.parse(original), appId: "dev.ramulus.desktop" }));
  await assert.rejects(release.publish(), /metadata/);
  await writeFile(feed, original);
  await writeFile(join(dir, manifest.assets[0].name), "bad");
  await assert.rejects(release.publish(), /digest/);
  assert.equal((await get("manifest.json")).status, 404);
  assert.equal((await store.readIndex()).index.history.length, 0);
});

test("distribution bounds concurrent transfers and verifies all assets before staging the manifest", async (t) => {
  const { store, build } = await fixture(t);
  const candidate = await build(1);
  const verified = new Set();
  let active = 0;
  let peak = 0;
  await candidate.publish({
    ...store,
    async upload(key, ...args) {
      if (key.endsWith("/manifest.json")) assert.equal(verified.size, candidate.manifest.assets.length);
      peak = Math.max(peak, ++active);
      await store.upload(key, ...args);
    },
    async verify(key, digest) {
      await store.verify(key, digest);
      verified.add(key);
      active--;
    },
  });
  assert.equal(peak, 3);
  assert.equal(active, 0);
  assert.equal(verified.size, candidate.manifest.assets.length + 1);
});

test("a transfer failure drains running transfers without starting more or publishing", async (t) => {
  const { store, build } = await fixture(t);
  const candidate = await build(1);
  let started = 0;
  let finished = 0;
  await assert.rejects(
    candidate.publish({
      ...store,
      async upload() {
        if (++started === 1) throw new Error("upload interrupted");
      },
      async verify() {
        await new Promise((resolve) => setImmediate(resolve));
        finished++;
      },
      publish: () => assert.fail("incomplete distribution"),
    }),
    /upload interrupted/,
  );
  assert.equal(started, 3);
  assert.equal(finished, 2);
  assert.equal((await store.readIndex()).index.history.length, 0);
});

test("readback failure keeps the last build and reconciles a lost switch receipt without re-upload", async (t) => {
  const { store, build, get } = await fixture(t);
  const first = await build(1);
  await first.publish();
  const next = await build(2);
  const interrupted = {
    ...store,
    async verify() {
      throw new Error("lost connection");
    },
  };
  await assert.rejects(next.publish(interrupted), /connection/);
  assert.equal((await (await get("manifest.json")).json()).version, first.version);
  assert.equal((await get(next.manifest.assets[0].url)).status, 404);
  const receipt = await next.publish({
    ...store,
    async writeIndex(...args) {
      await store.writeIndex(...args);
      throw new Error("connection reset");
    },
  });
  assert.deepEqual(await next.publish({ ...store, upload: () => assert.fail("already published") }), receipt);
  assert.equal((await (await get("nightly.yml")).json()).version, next.version);
  assert.equal((await get(first.manifest.assets[0].url)).status, 200);
  assert.equal(await allocate(store, request(2)), null);
});

test("late work, withdrawal, forward fix and retention respect source order and protect the last two versions", async (t) => {
  const { store, root, build, get } = await fixture(t);
  const a = await build(1),
    late = await build(2),
    b = await build(3),
    c = await build(4);
  await a.publish();
  await b.publish();
  await c.publish();
  await assert.rejects(late.publish(), /superseded/);
  await assert.rejects(withdraw(store, b.version), /current/);
  assert.equal(await withdraw(store, c.version, date(4)), b.version);
  await assert.rejects(c.publish(), /withdrawn/);
  assert.equal((await get(c.manifest.assets[0].url)).status, 404);
  assert.equal((await (await get("manifest.json")).json()).version, b.version);
  assert.equal(await allocate(store, { ...request(2), packagingRunId: 602, rebuild: true }), null);
  await prune(store, date(20));
  assert.equal((await get(a.manifest.assets[0].url)).status, 200);
  const fix = await build(21, { tags: ["v0.1.2"] });
  assert.equal(fix.version, "0.1.3-nightly.5");
  await fix.publish();
  await prune(store, date(22));
  assert.equal((await get(b.manifest.assets[0].url)).status, 200);
  await assert.rejects(readFile(join(root, buildKey(a.version, "manifest.json"))), { code: "ENOENT" });
  assert.equal((await store.readIndex()).index.garbage.length, 0);
});

test("the read-only Worker pins all platforms, supports resume, language selection and fails closed on corrupt storage", async (t) => {
  const { root, build, get } = await fixture(t);
  assert.match(await (await get("?lang=zh-CN")).text(), /暂无/);
  const one = await build(1);
  await one.publish();
  const en = await (await get("")).text();
  assert.ok(en.includes('<a href="https://ramulus.dev/download/">Download stable Ramulus</a>'));
  assert.match(en, /Check &lt;new&gt; UI &amp; updates/);
  assert.match(en, /Download .dmg/);
  assert.match(await (await get("", { headers: { "Accept-Language": "zh-CN" } })).text(), /下载 .dmg/);
  assert.equal((await get("", { method: "POST" })).status, 405);
  for (const name of Object.keys(feeds)) {
    const result = await get(name);
    assert.equal(result.headers.get("cache-control"), "no-store");
    assert.equal((await result.json()).version, one.version);
  }
  const file = one.manifest.assets[0];
  const res = await get(file.url, { headers: { range: "bytes=2-5" } });
  assert.equal(res.status, 206);
  assert.equal(res.headers.get("content-range"), `bytes 2-5/${file.size}`);
  assert.equal(await res.text(), "tifa");
  assert.equal(await (await get(file.url, { headers: { range: "bytes=-3" } })).text(), "dmg");
  assert.equal((await get(file.url, { headers: { range: "bytes=999999-" } })).status, 416);
  assert.equal((await get(file.url, { headers: { range: "bytes=0-3", "if-range": "other" } })).status, 200);
  assert.equal((await get(file.url, { method: "HEAD" })).body, null);
  assert.equal((await get("index.json")).status, 404);
  await writeFile(join(root, buildKey(one.version, "manifest.json")), "{}");
  assert.equal((await get("nightly.yml")).status, 503);
  await writeFile(join(root, indexKey), "{broken");
  const unavailable = await get("manifest.json");
  assert.equal(unavailable.status, 503);
  assert.equal(unavailable.headers.get("retry-after"), "60");
  assert.match(unavailable.headers.get("access-control-expose-headers"), /Retry-After/i);
});

test("only upstream main can request a build, and internal reruns use a fresh number", () => {
  const env = {
    GITHUB_REPOSITORY: "ramulus-ai/ramulus",
    GITHUB_REF: "refs/heads/main",
    GITHUB_EVENT_NAME: "workflow_run",
  };
  requireTrustedRun(env);
  for (const patch of [
    { GITHUB_REF: "refs/heads/test" },
    { GITHUB_REPOSITORY: "other/ramulus" },
    { GITHUB_EVENT_NAME: "pull_request" },
  ])
    assert.throws(() => requireTrustedRun({ ...env, ...patch }));
  assert.ok(buildSequence(8, 2) > buildSequence(8, 1));
  assert.ok(buildSequence(9, 1) > buildSequence(8, 99));
  assert.throws(() => buildSequence(8, 100));
  const run = {
    id: 55,
    path: ".github/workflows/nightly-build.yml",
    head_repository: { full_name: env.GITHUB_REPOSITORY },
    run_attempt: 2,
  };
  const read = (path) =>
    path.includes("/attempts/2/")
      ? { jobs: [{ name: `Verify Nightly 101.1 ${encode(9)}`, conclusion: "success" }] }
      : { workflow_runs: [run] };
  assert.ok(alreadyVerified(encode(9), 56, read));
  assert.ok(!alreadyVerified(encode(9), 55, read));
  assert.ok(!alreadyVerified(encode(10), 56, read));
});

test("do not roll back to a damaged predecessor, or accidentally make staged data public", async (t) => {
  const { store, root, build, get } = await fixture(t);
  const first = await build(1),
    other = await build(2);
  await first.publish();
  await other.publish();
  await writeFile(join(root, buildKey(first.version, first.manifest.assets[0].name)), "changed");
  await assert.rejects(withdraw(store, other.version), /digest/);
  assert.equal((await (await get("manifest.json")).json()).version, other.version);
  assert.equal((await get(first.manifest.assets[0].url)).status, 503);
});

test("racing immutable uploads cannot overwrite a mismatched object and cannot advance the pointer", async (t) => {
  const { store, build, get, root } = await fixture(t);
  const first = await build(1);
  const file = first.manifest.assets[0];
  const key = buildKey(first.version, file.name);
  await store.upload(key, join(first.dir, "LICENSE"));
  await assert.rejects(first.publish(), /digest/);
  assert.equal(await readFile(join(root, key), "utf8"), await readFile("LICENSE", "utf8"));
  assert.equal((await get("manifest.json")).status, 404);
});

test("unsigned CLI rehearsal uses the production platform metadata generator and preserves the verified artifact receipt", async (t) => {
  const { build, root } = await fixture(t);
  const run = await build(1);
  const info = {
    ...run.info,
    sha: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
    signing: { mac: false, win: false, android: false },
  };
  const env = {
    ...process.env,
    GITHUB_REPOSITORY: "ramulus-ai/ramulus",
    GITHUB_EVENT_NAME: "workflow_run",
    GITHUB_REF: "refs/heads/main",
    GITHUB_RUN_ID: String(info.packagingRunId),
    BUILD_INFO: JSON.stringify(info),
    DISTRIBUTE: "false",
    GITHUB_OUTPUT: join(root, "output"),
    GITHUB_STEP_SUMMARY: join(root, "summary"),
  };
  await saveAndroidEvidence(run.inputs, info);
  const out = join(root, "verified");
  execFileSync(process.execPath, ["scripts/release-nightly-cli.mjs", "assemble", out, run.inputs], {
    env,
    stdio: "pipe",
  });
  const manifest = await verifyBuild(out, info, { rehearsal: true });
  assert.equal(manifest.version, info.version);
  const { resolveDesktopUpdateTarget } = await import("../apps/desktop/src/main/update-package.ts");
  const { parseNightlyManifest, validateNightlyUpdateInfo } = await import(
    "../apps/desktop/src/main/nightly-updates.ts"
  );
  const parsed = parseNightlyManifest(manifest);
  assert.equal(parsed.desktopHostProtocol, 1);
  assert.equal(parsed.regressionRunId, info.regressionRunId);
  assert.equal(parsed.packagingRunId, info.packagingRunId);
  assert.throws(() => parseNightlyManifest({ ...manifest, packagingRunId: String(info.packagingRunId) }));
  for (const [platform, arch] of [
    ["darwin", "arm64"],
    ["darwin", "x64"],
    ["win32", "x64"],
    ["linux", "x64"],
  ]) {
    const target = resolveDesktopUpdateTarget(platform, arch);
    const feed = JSON.parse(await readFile(join(out, `nightly${target.feedSuffix}.yml`), "utf8"));
    const attempt = (metadata, build = parsed) => validateNightlyUpdateInfo(metadata, build, target);
    if (platform === "darwin") assert.throws(() => attempt(feed), /signing status/);
    else assert.equal(attempt(feed).target, target.target);
    for (const signedWindows of [false, true]) {
      const assets = manifest.assets.map((asset) =>
        asset.kind === "desktop" &&
        (asset.target.startsWith("darwin-") || (asset.target === "win32-x64" && signedWindows))
          ? { ...asset, signing: "signed" }
          : asset,
      );
      const marked = parseNightlyManifest(
        validateManifest({
          ...manifest,
          signing: { ...manifest.signing, mac: true, win: signedWindows },
          android: false,
          assets: assets.filter((a) => a.kind !== "android"),
        }),
      );
      const selected = attempt(feed, marked);
      assert.equal(selected.target, target.target);
      if (platform === "win32") assert.equal(selected.signing, signedWindows ? "signed" : "unsigned");
      for (const wrong of [
        { buildSha: encode(8) },
        { builtAt: date(8).toISOString() },
        { ramulusSummary: "wrong" },
        { appId: "dev.ramulus.desktop" },
        { channel: "beta" },
      ])
        assert.throws(() => attempt({ ...feed, ...wrong }, marked));
    }
  }
  assert.equal(
    await readFile(env.GITHUB_OUTPUT, "utf8"),
    `digest=${sha256(await readFile(join(out, "manifest.json")))}\n`,
  );
  assert.throws(
    () =>
      execFileSync(process.execPath, ["scripts/release-nightly-cli.mjs", "distribute", out], { env, stdio: "pipe" }),
    /verified artifact/,
  );
});

test("a verified reservation survives seven-day cleanup until the artifact retry window closes", async (t) => {
  const { store, build } = await fixture(t);
  const retry = await build(1);
  const expired = await build(2);
  await prune(store, date(14));
  await retry.publish();
  await prune(store, date(16));
  await assert.rejects(expired.publish(), /Unallocated/);
});

test("the distribution repository seals complete prereleases before promoting downloads and Web", async (t) => {
  assert.throws(() => githubStore({}), /token/);
  const { build } = await fixture(t);
  const one = await build(1, { hostedWeb: true });
  let blob,
    release,
    corrupt = false,
    interrupted = true;
  const files = new Map();
  const reply = (data) => Response.json(data);
  const missing = () => new Response(null, { status: 404 });
  const cdn = "https://release-assets.githubusercontent.com/";
  async function transport(input, init) {
    const url = new URL(input);
    const { pathname, hostname } = url;
    if (hostname === "api.github.com" || hostname === "uploads.github.com") {
      assert.equal(init.headers.authorization, "Bearer scoped");
      assert.equal(init.redirect, pathname.includes("/releases/assets/") ? "manual" : "error");
      assert.ok(pathname.startsWith("/repos/ramulus-ai/nightly/"));
      const path = pathname.slice("/repos/ramulus-ai/nightly/".length);
      if (path === "commits") return reply([]);
      if (path === `contents/${indexKey}`) {
        if (init.method === "GET") return blob ? reply(blob) : missing();
        const data = JSON.parse(init.body);
        if (data.sha !== blob?.sha) return new Response(null, { status: 409 });
        const current = JSON.parse(Buffer.from(data.content, "base64"));
        if (current.history.length) assert.ok(release.immutable && !release.draft);
        blob = { encoding: "base64", sha: sha256(data.content).slice(0, 40), content: data.content };
        return reply({});
      }
      if (path === "releases") {
        if (init.method === "GET") return reply(release ? [release] : []);
        const data = JSON.parse(init.body);
        assert.ok(data.draft && data.prerelease && data.make_latest === "false");
        assert.equal(data.tag_name, `v${one.version}`);
        assert.ok(!release);
        release = { ...data, id: 42, assets: [] };
        return reply(release);
      }
      if (path === `releases/tags/v${one.version}`) return release?.immutable ? reply(release) : missing();
      if (path === "releases/42/assets") {
        assert.equal(hostname, "uploads.github.com");
        assert.ok(release.draft);
        const name = url.searchParams.get("name");
        assert.ok(!files.has(name));
        const bytes = Buffer.from(await init.body.arrayBuffer());
        files.set(name, bytes);
        const asset = {
          id: files.size,
          name,
          state: "uploaded",
          digest: `sha256:${sha256(bytes)}`,
          size: bytes.length,
        };
        release.assets.push(asset);
        if (interrupted) {
          interrupted = false;
          throw Error("lost upload acknowledgement");
        }
        return reply(asset);
      }
      if (path.startsWith("releases/assets/"))
        return Response.redirect(cdn + release.assets[Number(path.split("/").at(-1)) - 1].name);
      if (path === "releases/42") {
        if (init.method === "PATCH") {
          assert.equal(files.size, one.manifest.assets.length + 1);
          assert.deepEqual(JSON.parse(init.body), { draft: false, prerelease: true, make_latest: "false" });
          release.draft = false;
          release.immutable = true;
        }
        if (init.method === "DELETE") {
          release = null;
          return new Response(null, { status: 204 });
        }
        return reply(release);
      }
      assert.fail(path);
    }
    assert.equal(init.headers?.authorization, undefined);
    if (hostname === "raw.githubusercontent.com") {
      assert.equal(pathname, `/ramulus-ai/nightly/main/${indexKey}`);
      return new Response(Buffer.from(blob.content, "base64"));
    }
    if (hostname === "github.com") {
      assert.ok(release.immutable);
      assert.ok(pathname.startsWith(`/ramulus-ai/nightly/releases/download/v${one.version}/`));
      return Response.redirect(cdn + pathname.split("/").at(-1));
    }
    assert.equal(`${url.origin}/`, cdn);
    const name = pathname.slice(1);
    const bytes = files.get(name);
    const range = init.headers?.range;
    if (range) {
      const [start, end] = range.slice(6).split("-").map(Number);
      return new Response(bytes.subarray(start, end + 1), {
        status: 206,
        headers: {
          "content-range": `bytes ${start}-${end}/${bytes.length}`,
          "content-length": String(end - start + 1),
        },
      });
    }
    return new Response(corrupt ? Buffer.alloc(bytes.length) : bytes, {
      headers: { "content-length": String(bytes.length) },
    });
  }
  const fresh = () => githubStore({ NIGHTLY_RELEASE_TOKEN: "scoped" }, transport);
  const store = fresh();
  assert.equal(await allocate(store, request(1)), one.version);
  const snapshot = await store.readIndex();
  assert.equal(await store.writeIndex(snapshot.index, "stale"), false);
  await assert.rejects(one.publish(store), /acknowledgement/);
  corrupt = true;
  await assert.rejects(one.publish(fresh()), /digest mismatch/);
  assert.equal((await store.readIndex()).index.history.length, 0);
  corrupt = false;
  const receipt = await one.publish(fresh());
  let now = 14_999;
  let indexes = 0;
  let manifests = 0;
  const downloads = githubDownloads(
    async (url, init) => {
      if (url.includes("raw.githubusercontent.com")) indexes++;
      if (url.startsWith(cdn) && url.endsWith("/manifest.json")) manifests++;
      return transport(url, init);
    },
    () => now,
  );
  const env = { NIGHTLY_STORE: downloads };
  const publicFetch = (url, init) =>
    (new URL(url).origin === hostedNightlyOrigin ? webWorker : worker).fetch(new Request(url, init), env);
  await checkPublicNightly(receipt, publicFetch);
  assert.equal(indexes, 1);
  assert.equal(manifests, 1);
  now++;
  assert.equal((await (await publicFetch(`${nightlyOrigin}manifest.json`)).json()).version, one.version);
  assert.equal(indexes, 2);
  assert.equal(manifests, 1);
  const edge = new Map();
  const pending = [];
  const original = globalThis.caches;
  t.after(() => {
    if (original) globalThis.caches = original;
    else delete globalThis.caches;
  });
  globalThis.caches = {
    default: {
      match: async (key) => edge.get(key)?.clone(),
      put: async (key, response) => edge.set(key, response),
    },
  };
  const app = () => webWorker.fetch(new Request(hostedNightlyOrigin), env, { waitUntil: (task) => pending.push(task) });
  const html = await (await app()).text();
  await Promise.all(pending);
  assert.match(html, /ramulus-shell/);
  assert.equal(edge.size, 1);
  assert.equal(await (await app()).text(), html);
  assert.equal(pending.length, 1);
  const corruptFeed = githubDownloads(async (url, init) => {
    const result = await transport(url, init);
    if (url === `${cdn}nightly.yml`)
      return new Response(Buffer.alloc(files.get("nightly.yml").length), { headers: result.headers });
    return result;
  });
  assert.equal(
    (await worker.fetch(new Request(`${nightlyOrigin}nightly.yml`), { NIGHTLY_STORE: corruptFeed })).status,
    503,
  );
  corrupt = true;
  assert.equal((await publicFetch(`${nightlyOrigin}nightly.yml`)).status, 503);
  corrupt = false;
  await withdraw(fresh(), one.version, date(2));
  now += 15_000;
  assert.equal((await app()).status, 503);
  assert.equal((await publicFetch(`${nightlyOrigin}manifest.json`)).status, 404);
  await assert.rejects(
    prune(
      {
        ...fresh(),
        remove: () => {
          throw Error("interrupted");
        },
      },
      date(10),
    ),
    /interrupted/,
  );
  assert.equal((await store.readIndex()).index.garbage.length, 1);
  await prune(fresh(), date(10));
  assert.equal(release, null);
  assert.equal((await store.readIndex()).index.garbage.length, 0);
});

test("Nightly index retries keep the slot and branch, then fail closed on an unavailable or invalid next slot", async () => {
  let now = 14_999;
  const urls = [];
  const pointer = { schema: 1, sequence: 0, pending: [], history: [], garbage: [] };
  const store = githubDownloads(
    async (url) => {
      urls.push(url);
      if (urls.length === 1) return new Response(null, { status: 503 });
      if (urls.length === 3) return new Response(null, { status: 503, headers: { "retry-after": "60" } });
      if (urls.length === 4) return Response.json({ ...pointer, history: null });
      return Response.json(pointer);
    },
    () => now,
  );
  assert.deepEqual(await (await store.get(indexKey)).json(), pointer);
  assert.deepEqual(await (await store.get(indexKey)).json(), pointer);
  assert.deepEqual(urls, [
    "https://raw.githubusercontent.com/ramulus-ai/nightly/main/nightly/index.json?slot=0",
    "https://raw.githubusercontent.com/ramulus-ai/nightly/refs/heads/main/nightly/index.json?slot=0",
  ]);
  now++;
  await assert.rejects(store.get(indexKey), /unavailable/);
  await assert.rejects(store.get(indexKey), /Invalid Nightly index/);
  assert.deepEqual(await (await store.get(indexKey)).json(), pointer);
  assert.equal(urls.length, 5);
  assert.ok(urls.slice(2).every((url) => url.endsWith("?slot=1")));
});

test("an older in-flight index read cannot replace the next Nightly slot", async () => {
  let now = 0;
  let requests = 0;
  const late = Promise.withResolvers();
  const pointer = { schema: 1, sequence: 0, pending: [], history: [], garbage: [] };
  const store = githubDownloads(
    async () => {
      requests++;
      return requests === 1 ? late.promise : Response.json({ ...pointer, sequence: 1 });
    },
    () => now,
  );
  const first = store.get(indexKey);
  now = 15_000;
  await store.get(indexKey);
  late.resolve(Response.json(pointer));
  await first;
  assert.equal((await (await store.get(indexKey)).json()).sequence, 1);
  assert.equal(requests, 2);
});

test("Nightly retries a transient read once and preserves the pinned range and redirect policy", async () => {
  const key = buildKey("0.1.2-nightly.1", "web.tar");
  const args = { range: { offset: 512, length: 12 }, expected: { size: 1024 } };
  const calls = [];
  const unavailable = new Response("busy", { status: 503 });
  const store = githubDownloads(async (url, init) => {
    calls.push({ url, init });
    if (calls.length === 1) return unavailable;
    return new Response("hello world!", {
      status: 206,
      headers: { "content-length": "12", "content-range": "bytes 512-523/1024" },
    });
  });
  const object = await store.get(key, args);
  assert.equal(await new Response(object.body).text(), "hello world!");
  assert.equal(unavailable.bodyUsed, true);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], calls[1]);
  assert.equal(calls[1].init.headers.range, "bytes=512-523");
  assert.equal(calls[1].init.redirect, "manual");
});

test("Nightly reads the same public index via the Contents API only when both raw paths are busy", async () => {
  let now = 0;
  const calls = [];
  const pointer = { schema: 1, sequence: 1, pending: [], history: [], garbage: [] };
  const store = githubDownloads(
    async (url, init) => {
      calls.push(url);
      assert.equal(init.redirect, "manual");
      assert.equal(init.cache, "no-store");
      if (url.startsWith("https://raw.githubusercontent.com/"))
        return new Response("Backend.max_conn reached", { status: 503, headers: { "retry-after": "0" } });
      assert.deepEqual(init.headers, { accept: "application/vnd.github.raw+json", "user-agent": "ramulus-nightly" });
      return Response.json(now ? { ...pointer, history: null } : pointer);
    },
    () => now,
  );
  assert.deepEqual(await (await store.get(indexKey)).json(), pointer);
  assert.deepEqual(await (await store.get(indexKey)).json(), pointer);
  assert.deepEqual(calls, [
    "https://raw.githubusercontent.com/ramulus-ai/nightly/main/nightly/index.json?slot=0",
    "https://raw.githubusercontent.com/ramulus-ai/nightly/refs/heads/main/nightly/index.json?slot=0",
    "https://api.github.com/repos/ramulus-ai/nightly/contents/nightly/index.json?ref=main&slot=0",
  ]);
  now = 15_000;
  await assert.rejects(store.get(indexKey), /Invalid Nightly index/);
  assert.equal(calls.length, 6);
  assert.ok(calls.slice(3).every((url) => url.endsWith("?slot=1") || url.endsWith("&slot=1")));
});

test("Nightly index retries stop at the API fallback and respect explicit backoff", async () => {
  for (const [failure, expected] of [
    [
      () => {
        throw Error("connection closed");
      },
      3,
    ],
    [() => new Response(null, { status: 502 }), 3],
    [() => new Response(null, { status: 503, headers: { "retry-after": "invalid" } }), 1],
    [() => new Response(null, { status: 503, headers: { "retry-after": "60" } }), 1],
    [() => new Response(null, { status: 403 }), 1],
  ]) {
    let calls = 0;
    const store = githubDownloads(async () => {
      calls++;
      return failure();
    });
    await assert.rejects(store.get(indexKey));
    assert.equal(calls, expected);
  }
});

test("Nightly download proxy rejects foreign redirect targets and ignored ranges", async () => {
  const key = buildKey("0.1.2-nightly.1", "web.tar");
  const args = { range: { offset: 512, length: 12 }, expected: { size: 1024 } };
  await assert.rejects(
    githubDownloads(async () => Response.redirect("https://example.org/file")).get(key, args),
    /origin/,
  );
  await assert.rejects(githubDownloads(async () => new Response("abc")).get(key, args), /Incomplete/);
});

test("both Nightly Workers reject index redirects with the pinned workerd compatibility date", async () => {
  const store = githubDownloads(async (_url, init) => {
    // This workerd version supports manual and follow. Manual exposes the 3xx
    // response without following it or throwing before the request is sent.
    assert.equal(init.redirect, "manual");
    assert.equal(init.cache, "no-store");
    return Response.redirect("https://example.org/index.json");
  });
  await assert.rejects(store.get(indexKey), /Nightly index unavailable/);
});

test("website Nightly links send users to the isolated downloads page", async () => {
  for (const url of ["https://ramulus.dev/nightly", "https://ramulus.dev/nightly/"]) {
    const response = await worker.fetch(new Request(url), {});
    assert.equal(response.status, 302);
    assert.equal(response.headers.get("location"), "https://ramulus.dev/download/nightly/");
  }
});

test("browser visits share the website shell while feeds and the basic page stay local", async (t) => {
  const { get, build } = await fixture(t);
  const release = await build(1);
  await release.publish();
  const headers = { accept: "text/html", "accept-language": "zh-CN,zh;q=0.9" };
  for (const [query, locale] of [
    ["", "zh-CN/"],
    ["?lang=en", ""],
    ["?lang=zh-TW", "zh-TW/"],
    ["?lang=//evil.test", ""],
  ]) {
    const result = await get(query, { headers });
    assert.equal(result.status, 302);
    assert.equal(result.headers.get("location"), `https://ramulus.dev/${locale}download/nightly/`);
    assert.equal(result.headers.get("cache-control"), "no-store");
  }
  assert.match(await (await get("?view=basic", { headers })).text(), /下载 .dmg/);
  assert.equal((await (await get("manifest.json", { headers })).json()).version, release.version);
  for (const name of Object.keys(feeds)) assert.equal((await get(name, { headers })).status, 200);
  assert.equal((await get(release.manifest.assets[0].url, { headers })).status, 200);
});
