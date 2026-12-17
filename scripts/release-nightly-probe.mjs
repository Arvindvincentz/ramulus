// Check the public read paths independently from R2 publisher credentials.
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { feeds, nightlyOrigin, validateFeed, validateManifest } from "../infra/releases-worker/nightly.mjs";
import { hostedNightlyOrigin } from "../infra/releases-worker/nightly-web-assets.mjs";
import { sha256 } from "./release-nightly-store.mjs";

export async function checkPublicNightly({ version, sha, digest }, fetchImpl = fetch) {
  const get = async (url, range) => {
    const res = await fetchImpl(url, {
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(20_000),
      ...(range ? { headers: { range } } : {}),
    });
    if (res.status !== (range ? 206 : 200)) throw Error(`Unexpected HTTP ${res.status} for ${url}`);
    return res;
  };
  const current = async () => {
    const body = await (await get(`${nightlyOrigin}manifest.json`)).text();
    const manifest = validateManifest(JSON.parse(body));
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

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [version, sha, digest] = process.argv.slice(2);
  for (let attempt = 1; ; attempt++) {
    try {
      await checkPublicNightly({ version, sha, digest });
      console.log(`Public Nightly downloads, feeds and hosted Web verified for ${version} (${sha})`);
      break;
    } catch (error) {
      if (attempt >= 3) throw error;
      await delay(5000 * attempt);
    }
  }
}
