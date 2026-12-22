import { isLoopbackHostname, isPrivateOrLocalHostname } from "@ramulus/core";

/** Chromium can mark an HTTPS page insecure as soon as it attempts a LAN ws:// connection. */
export function viewerSocketBase(origin: string, verifiedLanOrigin?: string | null): URL | null {
  const base = URL.parse(origin);
  if (!base || (base.protocol !== "https:" && base.protocol !== "http:")) return null;
  if (base.protocol === "http:" && globalThis.location?.protocol === "https:" && !isLoopbackHostname(base.hostname)) {
    if (base.origin !== verifiedLanOrigin || !isPrivateOrLocalHostname(base.hostname) || base.username || base.password)
      return null;
  }
  return base;
}

export function viewerSocketUrl(base: URL, wsPath: string): URL {
  const url = new URL(wsPath, base);
  // A ticket can supply the stream path, never a different Host or a protocol downgrade.
  if (url.origin !== base.origin) throw new Error("Unexpected viewer stream origin");
  url.protocol = base.protocol === "https:" ? "wss:" : "ws:";
  return url;
}
