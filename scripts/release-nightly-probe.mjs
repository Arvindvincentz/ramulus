// Check the public read paths independently from publisher credentials.
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import {
  feeds,
  nightlyOrigin,
  nightlyParts,
  validateFeed,
  validateManifest,
} from "../infra/releases-worker/nightly.mjs";
import { hostedNightlyOrigin } from "../infra/releases-worker/nightly-web-assets.mjs";
import { sha256 } from "./release-nightly-store.mjs";
import { ProbeReadError, probeReader } from "./release-probe-read.mjs";

class OlderPublicManifest extends Error {}

export function checkPublicNightly(receipt, fetchImpl = fetch) {
  return check(receipt, probeReader(fetchImpl));
}

async function check({ version, sha, digest }, read) {
  const get = async (url, range) => {
    const res = await read(url, {
      redirect: "error",
      cache: "no-store",
      ...(range ? { headers: { range } } : {}),
    });
    if (res.status !== (range ? 206 : 200)) throw Error(`Unexpected HTTP ${res.status} for ${url}`);
    return res;
  };
  const current = async () => {
    const body = await (await get(`${nightlyOrigin}manifest.json`)).text();
    const manifest = validateManifest(JSON.parse(body));
    // The Nightly sequence increases across release lines. GitHub's public
    // index can still serve the previous pointer after a successful switch.
    if (nightlyParts(manifest.version)[3] < nightlyParts(version)[3])
      throw new OlderPublicManifest(`Public Nightly manifest still points to ${manifest.version}, expected ${version}`);
    if (manifest.version !== version || manifest.sha !== sha || sha256(body) !== digest)
      throw Error("Public Nightly manifest no longer matches the authorized release");
    return manifest;
  };
  const manifest = await current();
  const page = await (await get(nightlyOrigin)).text();
  if (!manifest.hostedWeb || !page.includes(`href="${hostedNightlyOrigin}/"`) || !page.includes(version))
    throw Error("Public download page is missing the Nightly release");
  for (const name of Object.keys(feeds)) {
    validateFeed(manifest, name, await (await get(nightlyOrigin + name)).json());
  }
  // The publisher already verified full bytes from storage. Exercise actual ranged
  // download, cache identity and object length through the public Worker for every target.
  for (const file of manifest.assets) {
    const response = await get(file.url, "bytes=0-0");
    if (
      response.headers.get("etag") !== `"${file.sha256}"` ||
      response.headers.get("content-range") !== `bytes 0-0/${file.size}` ||
      (await response.arrayBuffer()).byteLength !== 1
    )
      throw Error(`Public asset mismatch: ${file.name}`);
  }
  const web = async (path) => {
    const response = await get(hostedNightlyOrigin + path);
    if (response.headers.get("x-ramulus-version") !== version || response.headers.get("x-ramulus-revision") !== sha)
      throw Error(`Hosted Web is out of sync: ${path}`);
    return response.text();
  };
  const html = await web("/");
  const sw = JSON.parse(/^const build = (\{.*\});$/m.exec(await web("/sw.js"))?.[1] ?? "null");
  if (
    !sw?.remote ||
    sw.release.channel !== "nightly" ||
    sw.release.version !== version ||
    sw.release.revision !== sha ||
    !html.includes(`name="ramulus-shell" content="${sw.id}"`) ||
    !html.includes('name="ramulus-web-mode" content="remote"') ||
    JSON.parse(await web("/manifest-nightly.webmanifest")).id !== "/?distribution=nightly" ||
    (await web("/invite")) !== html ||
    (await web("/auth/callback")) !== html
  )
    throw Error("Public Nightly PWA identity mismatch");
  const entry = sw.entry.find((path) => /^\/assets\/[\w.-]+\.js$/.test(path));
  if (!entry || !(await web(entry)).trim()) throw Error("Missing Web entry");
  await current();
}

export async function probePublicNightly(receipt, fetchImpl = fetch, wait = delay) {
  const read = probeReader(fetchImpl, wait);
  for (let attempt = 1; ; attempt++) {
    try {
      await check(receipt, read);
      return;
    } catch (error) {
      // Allow up to three minutes of backoff only for a valid older manifest.
      if (error instanceof ProbeReadError || attempt >= (error instanceof OlderPublicManifest ? 9 : 5)) throw error;
      await wait(5000 * attempt);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [version, sha, digest] = process.argv.slice(2);
  await probePublicNightly({ version, sha, digest });
  console.log(`Public Nightly downloads, feeds and hosted Web verified for ${version} (${sha})`);
}
