import { buildKey, feeds, indexKey, validateIndex, validateManifest } from "./nightly.mjs";
import { downloadPage } from "./nightly-page.mjs";

const headers = {
  "access-control-allow-origin": "*",
  "access-control-expose-headers": "Content-Range, ETag, Accept-Ranges",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
};

export async function readManifest(bucket, entry) {
  const object = await bucket.get(buildKey(entry.version, "manifest.json"));
  if (!object || object.size > 512 * 1024) throw new Error("Missing manifest");
  const bytes = await object.arrayBuffer();
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const digest = Array.from(hash, (n) => n.toString(16).padStart(2, "0")).join("");
  if (entry.digest !== digest) throw new Error("Invalid manifest hash");
  const manifest = validateManifest(JSON.parse(new TextDecoder().decode(bytes)));
  if (manifest.version !== entry.version || manifest.sha !== entry.sha) throw new Error("Invalid build");
  return { manifest, bytes };
}

// Electron's differential downloader can fall back to a full download. This endpoint
// advertises single byte ranges and never answers a range from another revision.
function parseRange(value, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(value);
  if (!match || (!match[1] && !match[2])) return null;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
  return start <= end ? { offset: start, length: end - start + 1 } : null;
}

async function serve(request, bucket) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/^\/nightly\/?/, "");
  const head = request.method === "HEAD";
  const json = { ...headers, "content-type": "application/json; charset=utf-8" };
  const notFound = () => new Response(null, { status: 404, headers });
  const immutable = /^builds\/([^/]+)\/([^/]+)$/.exec(path);
  if (path && !immutable && path !== "manifest.json" && !Object.hasOwn(feeds, path)) return notFound();
  const index = await bucket?.get(indexKey);
  const history = index ? validateIndex(await index.json()).history : [];
  const entry = immutable ? history.find((candidate) => candidate.version === immutable[1]) : history[0];
  const record = entry ? await readManifest(bucket, entry) : null;
  if (!path) {
    const language = url.searchParams.get("lang");
    const chinese = language === "zh-CN" || (!language && /^zh/i.test(request.headers.get("accept-language") ?? ""));
    return new Response(head ? null : downloadPage(record?.manifest, chinese), {
      headers: {
        ...headers,
        "content-type": "text/html; charset=utf-8",
        "content-security-policy":
          "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'",
        vary: "Accept-Language",
      },
    });
  }
  if (!record) return notFound();
  const { manifest, bytes } = record;
  const name = immutable ? immutable[2] : path;
  if (name === "manifest.json") return new Response(head ? null : bytes, { headers: json });
  const file = manifest.assets.find((a) => a.name === name);
  if (!file) return notFound();
  const etag = `"${file.sha256}"`;
  const responseHeaders = new Headers(Object.hasOwn(feeds, name) || name.endsWith(".json") ? json : headers);
  if (name === "ramulus-app-nightly.png") responseHeaders.set("content-type", "image/png");
  if (!responseHeaders.has("content-type")) {
    responseHeaders.set("content-type", "application/octet-stream");
    responseHeaders.set("content-disposition", `attachment; filename="${name}"`);
  }
  responseHeaders.set("etag", etag);
  responseHeaders.set("accept-ranges", "bytes");
  if (request.headers.get("if-none-match") === etag)
    return new Response(null, { status: 304, headers: responseHeaders });
  const ifRange = request.headers.get("if-range");
  const value = !head && (!ifRange || ifRange === etag) && request.headers.get("range");
  const range = value ? parseRange(value, file.size) : undefined;
  if (range === null)
    return new Response(null, { status: 416, headers: { ...headers, "content-range": `bytes */${file.size}` } });
  const key = buildKey(manifest.version, name);
  const object = head ? await bucket.head(key) : await bucket.get(key, range ? { range } : {});
  if (!object || object.size !== file.size || object.customMetadata?.sha256 !== file.sha256)
    throw new Error("Incomplete build");
  responseHeaders.set("content-length", String(range?.length ?? file.size));
  if (range)
    responseHeaders.set("content-range", `bytes ${range.offset}-${range.offset + range.length - 1}/${file.size}`);
  return new Response(head ? null : object.body, { status: range ? 206 : 200, headers: responseHeaders });
}

export async function serveNightly(request, bucket) {
  try {
    return await serve(request, bucket);
  } catch {
    return new Response(null, { status: 503, headers: { ...headers, "retry-after": "60" } });
  }
}
