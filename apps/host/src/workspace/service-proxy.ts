// Localhost & wildcard Worktree Service Proxy (`<service>--<branch>--<project>.localhost`).
// Gives every worktree's dev server its own isolated browser Origin (cookies, localStorage, SW)
// and deterministic human-readable hostname, forwarding both streaming HTTP and WebSocket upgrades
// exclusively from loopback callers to registered local loopback ports (IPv4 127.0.0.1 or IPv6 ::1).
import { createHash } from "node:crypto";
import { request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { createConnection } from "node:net";
import { type Duplex, Readable } from "node:stream";
import type { ReadableStream as NodeWebReadableStream } from "node:stream/web";

export interface ServiceProxyRoute {
  readonly hostname: string;
  readonly workspaceId: string;
  readonly service: string;
  readonly branch: string | null;
  readonly project: string;
  readonly port: number;
  readonly targetHost?: "127.0.0.1" | "::1";
  readonly createdAt: number;
  readonly aliasHostname?: string;
}

export interface RegisterServiceRouteInput {
  readonly workspaceId: string;
  readonly service: string;
  readonly branch?: string | null;
  readonly project: string;
  readonly port: number;
  readonly targetHost?: "127.0.0.1" | "::1";
  readonly baseDomain?: string;
}

export class ServiceProxyError extends Error {
  readonly code: "invalid_port" | "reserved_port" | "route_conflict";
  readonly status: number;

  constructor(code: "invalid_port" | "reserved_port" | "route_conflict", status: number, message: string) {
    super(message);
    this.name = "ServiceProxyError";
    this.code = code;
    this.status = status;
  }
}

const DNS_LABEL_MAX = 63;
const LOOPBACK_PROBE_TIMEOUT_MS = 350;
const LOOPBACK_CACHE_TTL_MS = 30_000;
const UPSTREAM_CONNECT_TIMEOUT_MS = 5_000;
const UPSTREAM_HEADER_TIMEOUT_MS = 30_000;

/** Strict loopback check for incoming client sockets (prevents unauthenticated LAN/remote exposure). */
export function isLoopbackRemoteAddress(addr: string | undefined | null): boolean {
  if (!addr) return false;
  const norm = addr.trim().toLowerCase();
  return norm === "127.0.0.1" || norm === "::1" || norm === "::ffff:127.0.0.1";
}

function slugSegment(raw: string, fallback: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || fallback;
}

/**
 * Builds a single leftmost DNS label (`<service>--<branch>--<project>` or `<service>--<project>`
 * for `main`/`master`), truncating with a deterministic 8-hex SHA-256 suffix when > 63 chars
 * so the hostname stays valid for single-level wildcard DNS and TLS (`*.localhost` / `*.apps.example.com`).
 */
export function buildServiceProxyLabel(service: string, branch: string | null | undefined, project: string): string {
  const svcSlug = slugSegment(service, "app");
  const projSlug = slugSegment(project, "workspace");
  const normBranch = branch?.trim() ?? "";
  const omitBranch = !normBranch || normBranch === "main" || normBranch === "master";
  const rawLabel = omitBranch
    ? `${svcSlug}--${projSlug}`
    : `${svcSlug}--${slugSegment(normBranch, "branch")}--${projSlug}`;
  if (rawLabel.length <= DNS_LABEL_MAX) return rawLabel;
  const hash = createHash("sha256").update(rawLabel).digest("hex").slice(0, 8);
  const prefix = rawLabel.slice(0, DNS_LABEL_MAX - 9).replace(/-+$/g, "");
  return `${prefix}-${hash}`;
}

export function buildServiceProxyHostname(
  service: string,
  branch: string | null | undefined,
  project: string,
  baseDomain = "localhost",
): string {
  const domain =
    baseDomain
      .trim()
      .toLowerCase()
      .replace(/^\.+|\.+$/g, "") || "localhost";
  return `${buildServiceProxyLabel(service, branch, project)}.${domain}`;
}

/** Extracts the lowercased hostname (without port) from an HTTP `Host` header. */
export function normalizeHostHeader(rawHost: string | undefined): string | null {
  if (!rawHost) return null;
  const trimmed = rawHost.trim().toLowerCase();
  if (!trimmed) return null;
  if (trimmed.startsWith("[")) {
    const end = trimmed.indexOf("]");
    return end > 0 ? trimmed.slice(0, end + 1) : null;
  }
  const colon = trimmed.indexOf(":");
  return colon >= 0 ? trimmed.slice(0, colon) : trimmed;
}

function canConnectLoopback(
  host: "127.0.0.1" | "::1",
  port: number,
  timeoutMs = LOOPBACK_PROBE_TIMEOUT_MS,
): Promise<boolean> {
  return new Promise<boolean>((resolveProbe) => {
    let settled = false;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolveProbe(ok);
    };
    const socket = createConnection({ host, port });
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

/** Picks the reachable loopback IPv4 (`127.0.0.1`) or IPv6 (`::1`) address for a local workspace port. */
export async function resolveReachableLoopback(
  port: number,
  preferred?: "127.0.0.1" | "::1",
): Promise<"127.0.0.1" | "::1" | null> {
  const order: Array<"127.0.0.1" | "::1"> = preferred === "::1" ? ["::1", "127.0.0.1"] : ["127.0.0.1", "::1"];
  for (const host of order) {
    if (await canConnectLoopback(host, port)) return host;
  }
  return null;
}

function safeSocketWrite(socket: Duplex, chunk: string | Buffer): void {
  if (socket.destroyed || !socket.writable) return;
  try {
    socket.write(chunk);
  } catch {
    // Ignore write failures on half-closed sockets.
  }
}

function isValidWebSocketUpgrade(req: IncomingMessage): boolean {
  if ((req.method ?? "").toUpperCase() !== "GET") return false;
  const upgrade = String(req.headers.upgrade ?? "")
    .trim()
    .toLowerCase();
  if (upgrade !== "websocket") return false;
  const conn = String(req.headers.connection ?? "").toLowerCase();
  if (!conn.split(",").some((part) => part.trim() === "upgrade")) return false;
  const key = String(req.headers["sec-websocket-key"] ?? "").trim();
  return key.length > 0;
}

interface LoopbackCacheEntry {
  host: "127.0.0.1" | "::1";
  expiresAt: number;
}

export class WorkspaceServiceProxy {
  private readonly routesByHost = new Map<string, ServiceProxyRoute>();
  private readonly loopbackCache = new Map<string, LoopbackCacheEntry>();
  private readonly now: () => number;
  private readonly publicBaseDomain: string | null;
  private readonly isReservedPort: (port: number) => boolean;

  constructor(
    options: {
      publicBaseDomain?: string | null;
      now?: () => number;
      isReservedPort?: (port: number) => boolean;
    } = {},
  ) {
    this.now = options.now ?? Date.now;
    this.publicBaseDomain =
      options.publicBaseDomain
        ?.trim()
        .toLowerCase()
        .replace(/^\.+|\.+$/g, "") || null;
    this.isReservedPort = options.isReservedPort ?? (() => false);
  }

  private async resolveTargetHost(route: ServiceProxyRoute): Promise<"127.0.0.1" | "::1" | null> {
    if (route.targetHost) return route.targetHost;
    const key = String(route.port);
    const cached = this.loopbackCache.get(key);
    const ts = this.now();
    if (cached && cached.expiresAt > ts) return cached.host;
    const probed = await resolveReachableLoopback(route.port);
    if (probed) {
      this.loopbackCache.set(key, { host: probed, expiresAt: ts + LOOPBACK_CACHE_TTL_MS });
    } else {
      this.loopbackCache.delete(key);
    }
    return probed;
  }

  private invalidateTargetHost(port: number): void {
    this.loopbackCache.delete(String(port));
  }

  register(input: RegisterServiceRouteInput): ServiceProxyRoute {
    if (!Number.isInteger(input.port) || input.port < 1 || input.port > 65535) {
      throw new ServiceProxyError("invalid_port", 400, `Invalid service proxy port: ${input.port}`);
    }
    if (this.isReservedPort(input.port)) {
      throw new ServiceProxyError(
        "reserved_port",
        400,
        `Port ${input.port} is reserved by Ramulus Host and cannot be proxied`,
      );
    }
    const hostname = buildServiceProxyHostname(
      input.service,
      input.branch,
      input.project,
      input.baseDomain ?? "localhost",
    );
    const publicHost =
      this.publicBaseDomain && !input.baseDomain
        ? buildServiceProxyHostname(input.service, input.branch, input.project, this.publicBaseDomain)
        : undefined;

    for (const candidate of publicHost ? [hostname, publicHost] : [hostname]) {
      const existing = this.routesByHost.get(candidate);
      if (existing && existing.workspaceId !== input.workspaceId) {
        throw new ServiceProxyError(
          "route_conflict",
          409,
          `Service proxy hostname "${candidate}" is already registered by another workspace`,
        );
      }
    }

    const route: ServiceProxyRoute = {
      hostname,
      workspaceId: input.workspaceId,
      service: input.service.trim() || "app",
      branch: input.branch?.trim() || null,
      project: input.project.trim() || "workspace",
      port: input.port,
      ...(input.targetHost ? { targetHost: input.targetHost } : {}),
      createdAt: this.now(),
      ...(publicHost ? { aliasHostname: publicHost } : {}),
    };
    this.routesByHost.set(hostname, route);
    if (publicHost) {
      this.routesByHost.set(publicHost, {
        ...route,
        hostname: publicHost,
        aliasHostname: hostname,
      });
    }
    this.invalidateTargetHost(input.port);
    return route;
  }

  unregister(hostname: string): boolean {
    const norm = normalizeHostHeader(hostname);
    if (!norm) return false;
    const existing = this.routesByHost.get(norm);
    if (!existing) return false;
    this.routesByHost.delete(norm);
    if (existing.aliasHostname) {
      const alias = this.routesByHost.get(existing.aliasHostname);
      if (alias && alias.workspaceId === existing.workspaceId) {
        this.routesByHost.delete(existing.aliasHostname);
      }
    }
    return true;
  }

  unregisterWorkspace(workspaceId: string): number {
    let removed = 0;
    for (const [host, route] of [...this.routesByHost.entries()]) {
      if (route.workspaceId === workspaceId) {
        this.routesByHost.delete(host);
        removed += 1;
      }
    }
    return removed;
  }

  list(workspaceId?: string): ServiceProxyRoute[] {
    const out: ServiceProxyRoute[] = [];
    for (const route of this.routesByHost.values()) {
      if (!workspaceId || route.workspaceId === workspaceId) out.push(route);
    }
    return out;
  }

  get(hostname: string): ServiceProxyRoute | null {
    const norm = normalizeHostHeader(hostname);
    if (!norm) return null;
    return this.routesByHost.get(norm) ?? null;
  }

  matchHost(rawHostHeader: string | undefined): ServiceProxyRoute | null {
    const host = normalizeHostHeader(rawHostHeader);
    if (!host) return null;
    return this.routesByHost.get(host) ?? null;
  }

  /**
   * Streams an HTTP Fetch `Request` whose `Host` header matches a registered `.localhost` route
   * strictly for loopback callers. Non-loopback callers always receive `null` (fail closed).
   */
  async handleFetch(request: Request, remoteAddress?: string): Promise<Response | null> {
    if (!isLoopbackRemoteAddress(remoteAddress)) return null;
    const rawHost = request.headers.get("host") ?? new URL(request.url).host;
    const route = this.matchHost(rawHost);
    if (!route) return null;

    const targetHost = await this.resolveTargetHost(route);
    if (!targetHost) {
      return new Response(`Workspace service "${route.service}" on port ${route.port} is unreachable`, {
        status: 502,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }

    const reqUrl = new URL(request.url);
    const forwardHeaders: Record<string, string> = {};
    request.headers.forEach((value, key) => {
      const lower = key.toLowerCase();
      if (
        lower === "connection" ||
        lower === "keep-alive" ||
        lower === "transfer-encoding" ||
        lower === "x-forwarded-host" ||
        lower === "x-forwarded-proto" ||
        lower === "x-forwarded-for"
      ) {
        return;
      }
      forwardHeaders[key] = value;
    });
    forwardHeaders["x-forwarded-host"] = rawHost;
    forwardHeaders["x-forwarded-proto"] = reqUrl.protocol.replace(/:$/, "");
    forwardHeaders["x-forwarded-for"] = remoteAddress ?? "127.0.0.1";

    return new Promise<Response>((resolveResponse) => {
      let settled = false;
      const settle = (resp: Response) => {
        if (settled) return;
        settled = true;
        cleanupAbort();
        resolveResponse(resp);
      };

      const upstream = httpRequest(
        {
          hostname: targetHost,
          port: route.port,
          method: request.method,
          path: `${reqUrl.pathname}${reqUrl.search}`,
          headers: forwardHeaders,
        },
        (res) => {
          // Headers received: clear header timeout so long-lived SSE/streaming responses stay alive.
          upstream.setTimeout(0);
          const respHeaders = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (v === undefined) continue;
            const lower = k.toLowerCase();
            if (lower === "transfer-encoding" || lower === "connection") continue;
            if (Array.isArray(v)) {
              for (const item of v) respHeaders.append(k, item);
            } else {
              respHeaders.set(k, v);
            }
          }
          const status = res.statusCode ?? 502;
          const bodyless = request.method === "HEAD" || status === 204 || status === 205 || status === 304;
          if (bodyless) {
            res.resume();
            settle(
              new Response(null, {
                status,
                statusText: res.statusMessage ?? "",
                headers: respHeaders,
              }),
            );
            return;
          }

          // Stream upstream body directly so SSE / chunked SSR dev servers work with O(1) memory.
          const webBody = new ReadableStream<Uint8Array>({
            start(controller) {
              res.on("data", (chunk: Buffer) => {
                try {
                  controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
                } catch {
                  res.destroy();
                }
              });
              res.once("end", () => {
                try {
                  controller.close();
                } catch {
                  // Already closed/errored.
                }
              });
              res.once("error", (err) => {
                try {
                  controller.error(err);
                } catch {
                  // Ignore double-close.
                }
              });
              res.once("aborted", () => {
                try {
                  controller.error(new Error("Upstream response aborted"));
                } catch {
                  // Ignore double-close.
                }
              });
            },
            cancel() {
              res.destroy();
              upstream.destroy();
            },
          });

          settle(
            new Response(webBody, {
              status,
              statusText: res.statusMessage ?? "",
              headers: respHeaders,
            }),
          );
        },
      );

      const onClientAbort = () => {
        upstream.destroy(new Error("Client request aborted"));
        settle(new Response("Client request aborted", { status: 499 }));
      };
      const cleanupAbort = () => {
        request.signal.removeEventListener("abort", onClientAbort);
      };
      if (request.signal.aborted) {
        onClientAbort();
        return;
      }
      request.signal.addEventListener("abort", onClientAbort, { once: true });

      upstream.setTimeout(UPSTREAM_HEADER_TIMEOUT_MS, () => {
        upstream.destroy(new Error("Upstream response timeout"));
      });
      upstream.on("error", (err) => {
        this.invalidateTargetHost(route.port);
        settle(
          new Response(`Upstream service error: ${err.message}`, {
            status: 502,
            headers: { "content-type": "text/plain; charset=utf-8" },
          }),
        );
      });

      if (request.method !== "GET" && request.method !== "HEAD" && request.body) {
        const nodeBody = Readable.fromWeb(request.body as unknown as NodeWebReadableStream<Uint8Array>);
        nodeBody.on("error", (err) => {
          upstream.destroy(err);
        });
        nodeBody.pipe(upstream);
      } else {
        upstream.end();
      }
    });
  }

  /**
   * Handles HTTP WebSocket `upgrade` (e.g. Vite HMR / dev WebSockets) strictly from loopback callers.
   * Rejects non-WebSocket upgrade smuggling attempts (`400 Bad Request`), never leaks raw 502 bytes
   * after upstream handshake starts, and cleans up both sides cleanly on disconnect or timeout.
   */
  handleUpgrade(req: IncomingMessage, clientSocket: Duplex, head: Buffer): boolean {
    const remoteAddr = req.socket?.remoteAddress;
    if (!isLoopbackRemoteAddress(remoteAddr)) return false;

    const rawHost = req.headers.host;
    const route = this.matchHost(rawHost);
    if (!route) return false;

    if (!isValidWebSocketUpgrade(req)) {
      safeSocketWrite(clientSocket, "HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      clientSocket.destroy();
      return true;
    }

    let abortedBeforeConnect = false;
    const onPreConnectClose = () => {
      abortedBeforeConnect = true;
    };
    clientSocket.once("close", onPreConnectClose);
    clientSocket.once("error", onPreConnectClose);

    void this.resolveTargetHost(route).then((targetHost) => {
      clientSocket.off("close", onPreConnectClose);
      clientSocket.off("error", onPreConnectClose);
      if (abortedBeforeConnect || clientSocket.destroyed) return;
      if (!targetHost) {
        safeSocketWrite(clientSocket, "HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
        clientSocket.destroy();
        return;
      }

      let upstreamResponded = false;
      const upstream = createConnection({ host: targetHost, port: route.port });
      upstream.setTimeout(UPSTREAM_CONNECT_TIMEOUT_MS, () => {
        if (!upstreamResponded) {
          upstream.destroy(new Error("Upstream WebSocket connect timeout"));
        }
      });

      upstream.once("connect", () => {
        if (clientSocket.destroyed) {
          upstream.destroy();
          return;
        }
        const lines: string[] = [`GET ${req.url ?? "/"} HTTP/1.1`];
        for (let i = 0; i < req.rawHeaders.length; i += 2) {
          const k = req.rawHeaders[i];
          const v = req.rawHeaders[i + 1];
          if (!k || v === undefined) continue;
          const lower = k.toLowerCase();
          if (lower === "x-forwarded-host" || lower === "x-forwarded-proto" || lower === "x-forwarded-for") continue;
          lines.push(`${k}: ${v}`);
        }
        if (rawHost) lines.push(`X-Forwarded-Host: ${rawHost}`);
        lines.push("X-Forwarded-Proto: http");
        lines.push(`X-Forwarded-For: ${remoteAddr ?? "127.0.0.1"}`);
        safeSocketWrite(upstream, `${lines.join("\r\n")}\r\n\r\n`);
        if (head.byteLength > 0) safeSocketWrite(upstream, head);
      });

      upstream.once("data", (firstChunk: Buffer) => {
        upstreamResponded = true;
        upstream.setTimeout(0);
        if (clientSocket.destroyed) {
          upstream.destroy();
          return;
        }
        safeSocketWrite(clientSocket, firstChunk);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });

      upstream.on("error", () => {
        this.invalidateTargetHost(route.port);
        if (!upstreamResponded && !clientSocket.destroyed) {
          safeSocketWrite(clientSocket, "HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
        }
        clientSocket.destroy();
      });
      clientSocket.on("error", () => upstream.destroy());
      clientSocket.on("close", () => upstream.destroy());
      upstream.on("close", () => clientSocket.destroy());
    });
    return true;
  }

  /** Helper for raw Node HTTP servers (loopback callers only). */
  handleNodeRequest(req: IncomingMessage, res: ServerResponse): boolean {
    const remoteAddr = req.socket?.remoteAddress;
    if (!isLoopbackRemoteAddress(remoteAddr)) return false;
    const route = this.matchHost(req.headers.host);
    if (!route) return false;
    const rawHost = req.headers.host ?? route.hostname;
    void this.resolveTargetHost(route).then((targetHost) => {
      if (res.writableEnded) return;
      if (!targetHost) {
        res.statusCode = 502;
        res.end("Upstream workspace service unreachable");
        return;
      }
      const headers: Record<string, string | string[] | undefined> = { ...req.headers };
      headers["x-forwarded-host"] = rawHost;
      headers["x-forwarded-proto"] = "http";
      headers["x-forwarded-for"] = remoteAddr ?? "127.0.0.1";
      const upstream = httpRequest(
        {
          hostname: targetHost,
          port: route.port,
          method: req.method ?? "GET",
          path: req.url ?? "/",
          headers,
        },
        (upRes) => {
          res.writeHead(upRes.statusCode ?? 502, upRes.headers);
          upRes.on("error", () => res.destroy());
          upRes.pipe(res);
        },
      );
      upstream.on("error", (err) => {
        this.invalidateTargetHost(route.port);
        if (!res.headersSent) {
          res.statusCode = 502;
          res.end(`Upstream service error: ${err.message}`);
        } else {
          res.destroy();
        }
      });
      req.on("aborted", () => upstream.destroy());
      req.pipe(upstream);
    });
    return true;
  }
}
