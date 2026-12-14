// Serves the built @ramulus/web static bundle directly from the Relay server in zero-install
// remote-Host mode. Injects `<meta name="ramulus-web-mode" content="remote">` into index.html
// so mobile browsers open directly into E2EE Relay pairing without installing Tailscale or a native app.
import { existsSync, readFileSync, statSync } from "node:fs";
import { open, readFile, stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, relative, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".wasm": "application/wasm",
  ".txt": "text/plain; charset=utf-8",
};

const RESERVED_PREFIXES = ["/v1/", "/push/", "/hooks/"];
const RESERVED_EXACT = new Set(["/healthz", "/v1", "/push", "/hooks"]);
const REMOTE_META_TAG = '<meta name="ramulus-web-mode" content="remote" />';

function injectRemoteModeMeta(html: string): string {
  if (/name=["']ramulus-web-mode["']/i.test(html)) return html;
  // Insert inside <head> before inline boot scripts so pre-first-paint hydration reads remote prefs first.
  const headOpen = html.match(/<head\b[^>]*>/i);
  if (headOpen?.index !== undefined) {
    const insertAt = headOpen.index + headOpen[0].length;
    return `${html.slice(0, insertAt)}\n    ${REMOTE_META_TAG}${html.slice(insertAt)}`;
  }
  const headClose = html.indexOf("</head>");
  if (headClose >= 0) {
    return `${html.slice(0, headClose)}  ${REMOTE_META_TAG}\n${html.slice(headClose)}`;
  }
  return `${REMOTE_META_TAG}\n${html}`;
}

export interface RelayWebShell {
  readonly rootDir: string;
  handleHttp(req: IncomingMessage, res: ServerResponse): Promise<boolean>;
}

export function createRelayWebShell(webDistDir: string): RelayWebShell {
  const rootDir = resolve(webDistDir);
  const indexFile = resolve(rootDir, "index.html");
  if (!existsSync(indexFile)) {
    throw new Error(`Relay Web shell index.html not found in ${rootDir}`);
  }
  let cachedMtime = statSync(indexFile).mtimeMs;
  let cachedIndexHtml = Buffer.from(injectRemoteModeMeta(readFileSync(indexFile, "utf8")), "utf8");
  const currentIndexHtml = async (): Promise<Buffer> => {
    try {
      const mtime = (await stat(indexFile)).mtimeMs;
      if (mtime !== cachedMtime) {
        cachedIndexHtml = Buffer.from(injectRemoteModeMeta(await readFile(indexFile, "utf8")), "utf8");
        cachedMtime = mtime;
      }
    } catch {
      // Keep last known good index.html during atomic replacement.
    }
    return cachedIndexHtml;
  };

  return {
    rootDir,
    async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
      let pathname: string;
      try {
        pathname = decodeURIComponent(new URL(req.url ?? "/", "http://relay.invalid").pathname);
      } catch {
        return false;
      }

      if (RESERVED_EXACT.has(pathname) || RESERVED_PREFIXES.some((prefix) => pathname.startsWith(prefix))) {
        return false;
      }
      if (req.method !== "GET" && req.method !== "HEAD") {
        return false;
      }

      const sendIndex = async () => {
        const html = await currentIndexHtml();
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "content-length": String(html.byteLength),
          "cache-control": "no-cache",
          "x-content-type-options": "nosniff",
          "referrer-policy": "no-referrer",
        });
        if (req.method === "HEAD") res.end();
        else res.end(html);
      };

      // Clean SPA entry paths
      if (
        pathname === "/" ||
        pathname === "/index.html" ||
        pathname === "/invite" ||
        pathname === "/invite/" ||
        pathname === "/app" ||
        pathname === "/app/" ||
        pathname === "/remote" ||
        pathname === "/remote/"
      ) {
        await sendIndex();
        return true;
      }

      const trimmed = pathname.replace(/^\/+/, "");
      const candidate = resolve(rootDir, trimmed);
      const rel = relative(rootDir, candidate);
      if (rel.startsWith("..") || rel.includes(`..${sep}`) || candidate === rootDir) {
        res.writeHead(404, { "cache-control": "no-store" }).end();
        return true;
      }

      const file = await open(candidate).catch(() => null);
      if (file) {
        try {
          const st = await file.stat();
          if (st.isFile()) {
            const ext = extname(candidate).toLowerCase();
            const contentType = MIME_TYPES[ext] ?? "application/octet-stream";
            const isImmutable = pathname.startsWith("/assets/");
            const isServiceWorker = pathname === "/sw.js";
            res.writeHead(200, {
              "content-type": contentType,
              "content-length": String(st.size),
              "cache-control": isImmutable
                ? "public, max-age=31536000, immutable"
                : isServiceWorker
                  ? "no-cache"
                  : "public, max-age=3600",
              "x-content-type-options": "nosniff",
              "referrer-policy": "no-referrer",
            });
            if (req.method === "HEAD") res.end();
            else {
              try {
                await pipeline(file.createReadStream(), res);
              } catch {
                // Client disconnected mid-stream.
              }
            }
            return true;
          }
        } finally {
          await file.close();
        }
      }

      if (extname(trimmed)) {
        res.writeHead(404, { "cache-control": "no-store" }).end();
        return true;
      }

      await sendIndex();
      return true;
    },
  };
}
