// Keep redirects behind the two read-only Workers. Existing clients reject
// redirects and pin both the update origin and each versioned download URL.
import { buildKey, feeds, indexKey } from "./nightly.mjs";

const repo = "ramulus-ai/nightly";
export function githubDownloads(transport = fetch) {
  async function read(key, { range, head = false, expected } = {}) {
    if (key === indexKey) {
      // Bound staleness of the mutable raw-file URL across GitHub edge caches.
      const url = `https://raw.githubusercontent.com/${repo}/main/${indexKey}?slot=${Math.floor(Date.now() / 15000)}`;
      const res = await transport(url, { redirect: "manual", cache: "no-store" });
      if (res.status === 404) return null;
      if (res.status !== 200) throw Error("Nightly index unavailable");
      return res;
    }
    const [, , version, name] = key.split("/");
    if (key !== buildKey(version, name)) throw Error("Unexpected asset key");
    const url = `https://github.com/${repo}/releases/download/v${version}/${name}`;
    const end = range ? range.offset + range.length - 1 : 0;
    const headers = range ? { range: `bytes=${range.offset}-${end}` } : {};
    const init = { method: head ? "HEAD" : "GET", headers, redirect: "manual" };
    let res = await transport(url, init);
    if (res.status === 302) {
      const location = new URL(res.headers.get("location"));
      if (location.origin !== "https://release-assets.githubusercontent.com")
        throw Error("Unexpected GitHub asset origin");
      res = await transport(location.href, init);
    }
    const length = Number(res.headers.get("content-length"));
    if (
      res.status !== (range ? 206 : 200) ||
      !Number.isSafeInteger(length) ||
      length <= 0 ||
      (expected && length !== (range?.length ?? expected.size)) ||
      (range && res.headers.get("content-range") !== `bytes ${range.offset}-${end}/${expected.size}`)
    )
      throw Error("Incomplete Nightly asset");
    // Immutable installers stream straight through. Clients check hashes and
    // signatures. The Web Worker authenticates each slice against its catalog.
    if (!head && !range && Object.hasOwn(feeds, name)) {
      if (length > 512 * 1024) throw Error("Oversized Nightly feed");
      const bytes = await res.arrayBuffer();
      const digest = await crypto.subtle.digest("SHA-256", bytes);
      if (Array.from(new Uint8Array(digest), (n) => n.toString(16).padStart(2, "0")).join("") !== expected.sha256)
        throw Error("Invalid Nightly feed");
      res = new Response(bytes);
    }
    return { size: range ? expected.size : length, arrayBuffer: () => res.arrayBuffer(), body: res.body };
  }
  return { get: read, head: (key, options) => read(key, { ...options, head: true }) };
}
