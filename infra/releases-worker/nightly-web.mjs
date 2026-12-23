import { githubDownloads } from "./nightly-github.mjs";
// One read-only application origin, separate from downloads. Always consult the
// live index before using a cached catalog, including after a withdrawal.
import { buildKey, indexKey, validateIndex } from "./nightly.mjs";
import { readManifest } from "./nightly-download.mjs";
import { webContentType } from "./nightly-web-assets.mjs";

const catalogs = new Map();
const baseHeaders = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "x-robots-tag": "noindex, nofollow, nosnippet",
  "referrer-policy": "no-referrer",
  "cross-origin-opener-policy": "same-origin",
  "permissions-policy": "camera=(self), microphone=(self), clipboard-read=(self), clipboard-write=(self)",
};
async function checked(object, expected) {
  if (!object) throw Error("Missing Web object");
  const bytes = await object.arrayBuffer();
  if (bytes.byteLength !== expected.size) throw Error("Wrong Web resource size");
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  if (Array.from(hash, (n) => n.toString(16).padStart(2,"0")).join("") !== expected.sha256)
    throw Error("Invalid Web resource digest");
  return bytes;
}

async function catalog(bucket, entry) {
  const cached = catalogs.get(entry.digest);
  if (cached && cached.version === entry.version && cached.sha === entry.sha) return cached;
  const { manifest } = await readManifest(bucket, entry);
  if (!manifest.hostedWeb) return null;
  const table = manifest.assets.find(a => a.name === "web-assets.json");
  const tar = manifest.assets.find(a => a.name === "web.tar");
  if (table.size > 1024 * 1024) throw Error("Oversize Web catalog");
  const raw = await checked(await bucket.get(buildKey(entry.version, table.name)), table);
  const value = JSON.parse(new TextDecoder().decode(raw));
  if (value.schema !== 1 || value.version !== entry.version || value.sha !== entry.sha)
    throw Error("Web identity mismatch");
  if (catalogs.size >= 10) catalogs.delete(catalogs.keys().next().value);
  const result = { ...value, tar };
  catalogs.set(entry.digest, result);
  return result;
}

// Serve only actual application entry points. Never turn missing assets, APIs,
// OAuth provider routes or arbitrary requests into successful HTML responses.
const navigation = /^\/(?:index\.html|auth\/(?:callback|device)|s\/[\w-]+|invite|app|remote|pair|demo)?\/?$/;
const missing = () => new Response(null, { status: 404, headers: baseHeaders });

async function serve(request, bucket, ctx) {
  if (request.method !== "GET" && request.method !== "HEAD")
    return new Response(null, {status:405, headers:{...baseHeaders,allow:"GET, HEAD"}});
  const path = new URL(request.url).pathname;
  // Independent of the release archive so withdrawn and older builds share the policy.
  if (path === "/robots.txt") {
    return new Response(request.method === "HEAD" ? null : "User-agent: *\nAllow: /\n", {
      headers: { ...baseHeaders, "content-type": "text/plain; charset=utf-8" },
    });
  }
  const name = navigation.test(path) ? "index.html" : path.slice(1);
  const type = webContentType(name);
  if (!type || !/^(?:(?:assets|legal)\/)?[a-zA-Z0-9_+@.-]+$/.test(name)) return missing();
  const index = await bucket.get(indexKey);
  if (!index) throw Error("No release");
  const {history} = validateIndex(await index.json());
  if (!history.length) throw Error("No release");
  const hashed = /^assets\/.+-[\w-]{8,}\.[a-z0-9]+$/.test(name);
  // Only hashed lazy chunks may come from retained releases, for older open tabs.
  for (const entry of history.slice(0, hashed ? 10 : 1)) {
    const current = await catalog(bucket, entry);
    if (!current) {
      if (entry === history[0]) throw Error("Web unavailable");
      continue;
    }
    if (!Object.hasOwn(current.files, name)) continue;
    const file = current.files[name];
    if (!Number.isSafeInteger(file.offset) || file.offset < 512 || !Number.isSafeInteger(file.size) ||
      file.size < 1 || file.size > 32 * 1024 * 1024 || file.offset + file.size > current.tar.size)
      throw Error("Invalid Web resource bounds");
    const headers = { ...baseHeaders, "content-type": type, etag: `"${file.sha256}"`,
      "x-ramulus-version": current.version, "x-ramulus-revision": current.sha,
      ...(hashed ? { "cache-control": "public, max-age=31536000, immutable" } : {}) };
    const key = buildKey(entry.version, current.tar.name);
    const head = request.method === "HEAD";
    if (hashed && request.headers.get("if-none-match") === headers.etag)
      return new Response(null, {status:304,headers});
    // Resolve the live catalog before using any cached bytes. A rollback
    // cannot expose an entry page or chunk from a withdrawn build.
    const cache = ctx && !head && globalThis.caches?.default;
    const cacheKey = new URL("/.nightly-cache/" + file.sha256, request.url).href;
    const cached = cache && await cache.match(cacheKey).catch(() => null);
    let body = null;
    if (cached) {
      body = await checked(cached, file);
    } else {
      const object = head
        ? await bucket.head(key, {expected:current.tar})
        : await bucket.get(key, {expected:current.tar, range:{offset:file.offset,length:file.size}});
      if (object?.size !== current.tar.size) throw Error("Invalid Web archive");
      if (!head) body = await checked(object, file);
      if (cache) {
        const copy = new Response(body, {headers:{"cache-control":"public, max-age=86400"}});
        ctx.waitUntil(cache.put(cacheKey, copy).catch(() => {}));
      }
    }
    return new Response(body, {headers:{...headers,"content-length":String(file.size)}});
  }
  return missing();
}

export default {
  async fetch(request, env, ctx) {
    try {
      return await serve(request, env.NIGHTLY_STORE ?? githubDownloads(), ctx);
    } catch {
      return new Response(null, { status:503, headers:{...baseHeaders, "retry-after":"60"} });
    }
  },
};
