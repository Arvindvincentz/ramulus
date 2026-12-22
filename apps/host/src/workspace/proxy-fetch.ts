// Zero-dependency proxy-aware HTTPS fetch helper for Host outbound fetches (e.g. GitHub avatars).
// Honors `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY` / `NO_PROXY` env vars and macOS System Proxy (`scutil --proxy`),
// supports both HTTP CONNECT and SOCKS5 (hostname resolution at proxy) tunnels over `node:net` + `node:tls`,
// and transparently falls back between proxy and direct fetch on connection failure.
import { execFile } from "node:child_process";
import * as https from "node:https";
import * as net from "node:net";
import * as tls from "node:tls";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const MAC_PROXY_CACHE_TTL_MS = 60_000;
const MAC_PROXY_PROBE_TIMEOUT_MS = 1_500;

export interface ResolvedProxyConfig {
  proxyUrl: string | null;
  noProxy: string[];
}

interface MacProxyCacheEntry {
  expiresAt: number;
  config: ResolvedProxyConfig;
}

let macProxyCache: MacProxyCacheEntry | null = null;
let macProxyInflight: Promise<ResolvedProxyConfig> | null = null;

/** Parses `scutil --proxy` output into an HTTP/SOCKS proxy URL and bypass list. */
export function parseMacScutilProxyOutput(stdout: string): ResolvedProxyConfig {
  const map = new Map<string, string>();
  const exceptions: string[] = [];
  let inExceptions = false;

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^ExceptionsList\s*:\s*<array>/i.test(line)) {
      inExceptions = true;
      continue;
    }
    if (inExceptions) {
      if (line === "}") {
        inExceptions = false;
        continue;
      }
      const itemMatch = /^\d+\s*:\s*(.+)$/.exec(line);
      if (itemMatch?.[1]) exceptions.push(itemMatch[1].trim());
      continue;
    }
    const kv = /^([A-Za-z0-9_]+)\s*:\s*(.+)$/.exec(line);
    if (kv?.[1] && kv[2]) {
      map.set(kv[1], kv[2].trim());
    }
  }

  const httpsEnabled = map.get("HTTPSEnable") === "1";
  const httpsHost = map.get("HTTPSProxy")?.trim();
  const httpsPort = Number(map.get("HTTPSPort") ?? "");
  if (httpsEnabled && httpsHost && Number.isInteger(httpsPort) && httpsPort > 0 && httpsPort <= 65535) {
    return { proxyUrl: `http://${httpsHost}:${httpsPort}`, noProxy: exceptions };
  }

  const httpEnabled = map.get("HTTPEnable") === "1";
  const httpHost = map.get("HTTPProxy")?.trim();
  const httpPort = Number(map.get("HTTPPort") ?? "");
  if (httpEnabled && httpHost && Number.isInteger(httpPort) && httpPort > 0 && httpPort <= 65535) {
    return { proxyUrl: `http://${httpHost}:${httpPort}`, noProxy: exceptions };
  }

  const socksEnabled = map.get("SOCKSEnable") === "1";
  const socksHost = map.get("SOCKSProxy")?.trim();
  const socksPort = Number(map.get("SOCKSPort") ?? "");
  if (socksEnabled && socksHost && Number.isInteger(socksPort) && socksPort > 0 && socksPort <= 65535) {
    return { proxyUrl: `socks5://${socksHost}:${socksPort}`, noProxy: exceptions };
  }

  return { proxyUrl: null, noProxy: exceptions };
}

async function probeMacSystemProxy(): Promise<ResolvedProxyConfig> {
  if (process.platform !== "darwin") return { proxyUrl: null, noProxy: [] };
  const now = Date.now();
  if (macProxyCache && now < macProxyCache.expiresAt) return macProxyCache.config;
  if (macProxyInflight) return macProxyInflight;

  macProxyInflight = (async () => {
    try {
      const { stdout } = await execFileAsync("/usr/sbin/scutil", ["--proxy"], {
        timeout: MAC_PROXY_PROBE_TIMEOUT_MS,
        encoding: "utf8",
      });
      const parsed = parseMacScutilProxyOutput(stdout);
      macProxyCache = { expiresAt: Date.now() + MAC_PROXY_CACHE_TTL_MS, config: parsed };
      return parsed;
    } catch {
      const empty: ResolvedProxyConfig = { proxyUrl: null, noProxy: [] };
      macProxyCache = { expiresAt: Date.now() + 15_000, config: empty };
      return empty;
    } finally {
      macProxyInflight = null;
    }
  })();

  return macProxyInflight;
}

function normalizeProxyUrl(raw: string | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  try {
    const parsed = new URL(withScheme);
    if (
      parsed.protocol !== "http:" &&
      parsed.protocol !== "https:" &&
      parsed.protocol !== "socks5:" &&
      parsed.protocol !== "socks5h:" &&
      parsed.protocol !== "socks:"
    ) {
      return null;
    }
    if (!parsed.hostname) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

export function shouldBypassProxy(hostname: string, noProxyList: readonly string[]): boolean {
  const target = hostname.toLowerCase();
  for (const rawRule of noProxyList) {
    const rule = rawRule.trim().toLowerCase();
    if (!rule) continue;
    if (rule === "*") return true;
    const withoutPort = rule.replace(/:\d+$/, "");
    if (withoutPort === target) return true;
    if (withoutPort.startsWith("*.")) {
      const suffix = withoutPort.slice(1); // ".example.com"
      if (target.endsWith(suffix) || target === suffix.slice(1)) return true;
    } else if (withoutPort.startsWith(".")) {
      if (target.endsWith(withoutPort) || target === withoutPort.slice(1)) return true;
    } else if (target.endsWith(`.${withoutPort}`)) {
      return true;
    }
  }
  return false;
}

export async function resolveOutboundProxyForHost(
  hostname: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | null> {
  const envProxy =
    normalizeProxyUrl(env.HTTPS_PROXY) ??
    normalizeProxyUrl(env.https_proxy) ??
    normalizeProxyUrl(env.ALL_PROXY) ??
    normalizeProxyUrl(env.all_proxy) ??
    normalizeProxyUrl(env.HTTP_PROXY) ??
    normalizeProxyUrl(env.http_proxy);
  const envNoProxy = (env.NO_PROXY ?? env.no_proxy ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  if (envProxy) {
    return shouldBypassProxy(hostname, envNoProxy) ? null : envProxy;
  }

  const macProxy = await probeMacSystemProxy();
  if (!macProxy.proxyUrl) return null;
  const combinedBypass = [...envNoProxy, ...macProxy.noProxy];
  return shouldBypassProxy(hostname, combinedBypass) ? null : macProxy.proxyUrl;
}

function connectHttpProxyTunnel(
  proxy: URL,
  targetHost: string,
  targetPort: number,
  signal?: AbortSignal | null,
): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error("Aborted"));
      return;
    }
    const proxyPort = Number(proxy.port) || (proxy.protocol === "https:" ? 443 : 8080);
    const socket =
      proxy.protocol === "https:"
        ? tls.connect({ host: proxy.hostname, port: proxyPort, servername: proxy.hostname })
        : net.connect({ host: proxy.hostname, port: proxyPort });

    let settled = false;
    let headerBuf = Buffer.alloc(0);

    const cleanup = () => {
      signal?.removeEventListener("abort", onAbort);
      socket.removeListener("data", onData);
      socket.removeListener("error", onError);
      socket.removeListener("close", onClose);
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.destroy();
      reject(err);
    };
    const onAbort = () => fail(new Error("Proxy tunnel aborted"));
    const onError = (err: Error) => fail(err);
    const onClose = () => fail(new Error("Proxy closed connection before CONNECT completed"));

    const onData = (chunk: Buffer) => {
      headerBuf = Buffer.concat([headerBuf, chunk]);
      if (headerBuf.length > 16_384) {
        fail(new Error("Proxy CONNECT response headers too large"));
        return;
      }
      const sep = headerBuf.indexOf("\r\n\r\n");
      if (sep === -1) return;
      const head = headerBuf.subarray(0, sep).toString("latin1");
      const statusMatch = /^HTTP\/\d\.\d\s+(\d{3})\b/i.exec(head);
      const statusCode = statusMatch?.[1] ? Number(statusMatch[1]) : 0;
      if (statusCode < 200 || statusCode >= 300) {
        fail(new Error(`Proxy CONNECT failed with HTTP ${statusCode || "invalid"}`));
        return;
      }
      settled = true;
      cleanup();
      const extra = headerBuf.subarray(sep + 4);
      if (extra.length > 0) socket.unshift(extra);
      resolve(socket);
    };

    signal?.addEventListener("abort", onAbort, { once: true });
    socket.on("error", onError);
    socket.on("close", onClose);
    socket.on("data", onData);

    const authHeader =
      proxy.username || proxy.password
        ? `Proxy-Authorization: Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString("base64")}\r\n`
        : "";
    const reqStr =
      `CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\n` +
      `Host: ${targetHost}:${targetPort}\r\n` +
      authHeader +
      `Proxy-Connection: Keep-Alive\r\n\r\n`;

    const writeConnect = () => {
      if (!settled) socket.write(reqStr);
    };
    if (proxy.protocol === "https:") socket.once("secureConnect", writeConnect);
    else socket.once("connect", writeConnect);
  });
}

function connectSocks5Tunnel(
  proxy: URL,
  targetHost: string,
  targetPort: number,
  signal?: AbortSignal | null,
): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error("Aborted"));
      return;
    }
    const proxyPort = Number(proxy.port) || 1080;
    const socket = net.connect({ host: proxy.hostname, port: proxyPort });
    let settled = false;
    let stage: "greeting" | "connect" = "greeting";
    let buf = Buffer.alloc(0);

    const cleanup = () => {
      signal?.removeEventListener("abort", onAbort);
      socket.removeListener("data", onData);
      socket.removeListener("error", onError);
      socket.removeListener("close", onClose);
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.destroy();
      reject(err);
    };
    const onAbort = () => fail(new Error("SOCKS5 tunnel aborted"));
    const onError = (err: Error) => fail(err);
    const onClose = () => fail(new Error("SOCKS5 proxy closed connection"));

    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      if (stage === "greeting") {
        if (buf.length < 2) return;
        if (buf[0] !== 0x05 || buf[1] !== 0x00) {
          fail(new Error(`SOCKS5 handshake rejected (method=${buf[1]})`));
          return;
        }
        buf = buf.subarray(2);
        stage = "connect";
        const hostBytes = Buffer.from(targetHost, "utf8");
        if (hostBytes.length > 255) {
          fail(new Error("SOCKS5 hostname too long"));
          return;
        }
        const req = Buffer.alloc(7 + hostBytes.length);
        req[0] = 0x05;
        req[1] = 0x01; // CONNECT
        req[2] = 0x00;
        req[3] = 0x03; // DOMAINNAME (remote DNS resolution at proxy)
        req[4] = hostBytes.length;
        hostBytes.copy(req, 5);
        req.writeUInt16BE(targetPort, 5 + hostBytes.length);
        socket.write(req);
        if (buf.length === 0) return;
      }

      if (stage === "connect") {
        if (buf.length < 4) return;
        if (buf[0] !== 0x05 || buf[1] !== 0x00) {
          fail(new Error(`SOCKS5 CONNECT failed (rep=${buf[1]})`));
          return;
        }
        const atyp = buf[3];
        let needed = 0;
        if (atyp === 0x01) needed = 4 + 4 + 2;
        else if (atyp === 0x04) needed = 4 + 16 + 2;
        else if (atyp === 0x03) {
          if (buf.length < 5) return;
          needed = 4 + 1 + (buf[4] ?? 0) + 2;
        } else {
          fail(new Error(`SOCKS5 unsupported ATYP ${atyp}`));
          return;
        }
        if (buf.length < needed) return;
        settled = true;
        cleanup();
        const extra = buf.subarray(needed);
        if (extra.length > 0) socket.unshift(extra);
        resolve(socket);
      }
    };

    signal?.addEventListener("abort", onAbort, { once: true });
    socket.on("error", onError);
    socket.on("close", onClose);
    socket.on("data", onData);
    socket.once("connect", () => {
      if (!settled) socket.write(Buffer.from([0x05, 0x01, 0x00]));
    });
  });
}

async function fetchHttpsViaProxy(targetUrl: URL, tunnelSocket: net.Socket, request: Request): Promise<Response> {
  const targetPort = Number(targetUrl.port) || 443;
  const { signal } = request;
  signal.throwIfAborted();

  const tlsSocket = tls.connect({
    socket: tunnelSocket,
    servername: targetUrl.hostname,
    ALPNProtocols: ["http/1.1"],
  });

  const headers: Record<string, string> = {};
  request.headers.forEach((value, key) => {
    headers[key] = value;
  });
  headers.connection = "close";

  return new Promise<Response>((resolve, reject) => {
    let settled = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      tlsSocket.destroy();
      reject(err);
    };
    const onAbort = () => fail(new Error("Proxied HTTPS request aborted"));
    signal?.addEventListener("abort", onAbort, { once: true });

    const req = https.request(
      {
        host: targetUrl.hostname,
        port: targetPort,
        path: `${targetUrl.pathname}${targetUrl.search}`,
        method: request.method,
        headers,
        createConnection: () => tlsSocket,
      },
      (res) => {
        if (settled) {
          res.resume();
          return;
        }
        settled = true;
        const status = res.statusCode ?? 502;
        const resHeaders = new Headers();
        for (const [k, v] of Object.entries(res.headers)) {
          if (Array.isArray(v)) {
            for (const item of v) resHeaders.append(k, item);
          } else if (typeof v === "string") {
            resHeaders.set(k, v);
          }
        }
        const isNullBodyStatus = status === 204 || status === 205 || status === 304 || (status >= 300 && status < 400);
        if (isNullBodyStatus) {
          signal?.removeEventListener("abort", onAbort);
          res.resume();
          resolve(new Response(null, { status, headers: resHeaders }));
          return;
        }
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            const onStreamAbort = () => {
              res.destroy();
              tlsSocket.destroy();
              try {
                controller.error(new Error("Proxied HTTPS stream aborted"));
              } catch {
                // Already closed or errored.
              }
            };
            signal?.removeEventListener("abort", onAbort);
            signal?.addEventListener("abort", onStreamAbort, { once: true });
            res.on("data", (chunk: Buffer) => {
              try {
                controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
              } catch {
                res.destroy();
              }
            });
            res.on("end", () => {
              signal?.removeEventListener("abort", onStreamAbort);
              try {
                controller.close();
              } catch {
                // Already closed.
              }
            });
            res.on("error", (err) => {
              signal?.removeEventListener("abort", onStreamAbort);
              try {
                controller.error(err);
              } catch {
                // Already errored.
              }
            });
          },
          cancel() {
            res.destroy();
            tlsSocket.destroy();
          },
        });
        resolve(new Response(body, { status, headers: resHeaders }));
      },
    );
    req.on("error", (err) => fail(err));
    tlsSocket.on("error", (err) => fail(err));
    // Let Request serialize the Host's JSON, URL-encoded OAuth forms and MCP bytes.
    if (request.body) {
      void request
        .arrayBuffer()
        .then((payload) => req.end(Buffer.from(payload)))
        .catch(fail);
    } else {
      req.end();
    }
  });
}

/**
 * Creates a proxy-aware `fetch` implementation for Host HTTPS calls (e.g. GitHub avatars).
 * Uses `HTTPS_PROXY`/`HTTP_PROXY`/`ALL_PROXY` or macOS System Proxy when configured,
 * and falls back transparently to direct `globalThis.fetch` if the proxy is unreachable.
 */
export function createProxyAwareFetch(options?: {
  getEnv?: () => NodeJS.ProcessEnv;
  directFetch?: typeof fetch;
  /** Limit proxy routing to these exact HTTPS origins when sharing a transport across providers. */
  proxyOrigins?: ReadonlySet<string>;
}): typeof fetch {
  const getEnv = options?.getEnv ?? (() => process.env);
  const directFetch = options?.directFetch ?? globalThis.fetch;

  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return directFetch(input, init);
    }
    if (parsed.protocol !== "https:" || (options?.proxyOrigins && !options.proxyOrigins.has(parsed.origin))) {
      return directFetch(input, init);
    }
    const proxyUrl = await resolveOutboundProxyForHost(parsed.hostname, getEnv());
    if (!proxyUrl) {
      return directFetch(input, init);
    }
    const request = new Request(input, init);
    let tunnel: net.Socket | undefined;
    try {
      const proxy = new URL(proxyUrl);
      const connect = proxy.protocol.startsWith("socks") ? connectSocks5Tunnel : connectHttpProxyTunnel;
      tunnel = await connect(proxy, parsed.hostname, Number(parsed.port) || 443, request.signal);
      return await fetchHttpsViaProxy(parsed, tunnel, request);
    } catch (proxyErr) {
      // A failed CONNECT cannot have sent the HTTP request. After that point never
      // replay a registration, token exchange or tool call whose outcome is unknown.
      tunnel?.destroy();
      if (request.signal.aborted || (tunnel && request.method !== "GET" && request.method !== "HEAD")) throw proxyErr;
      return directFetch(request);
    }
  };
}
