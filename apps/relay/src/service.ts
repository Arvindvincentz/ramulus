import { randomBytes, timingSafeEqual } from "node:crypto";
import { createSocket, type Socket as UdpSocket } from "node:dgram";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createTlsServer, type ServerOptions } from "node:https";
import {
  decodeSessionFrame,
  encodeRelayControlMessage,
  encodeSessionFrame,
  isRelayHostId,
  isRelayToken,
  PeerRelayDescriptor,
  parseRelayControlMessage,
  RELAY_AUTH_FAILED_CODE,
  RELAY_BUFFER_BYTES,
  RELAY_CHALLENGE_PREFIX,
  RELAY_CTRL_PREFIX,
  RELAY_FRAME_BYTES,
  RELAY_HOST_AUTH_HEADER,
  RELAY_HOST_FRAME_BYTES,
  RELAY_HOST_OFFLINE_CODE,
  RELAY_HOST_SESSIONS,
  RELAY_IDLE_TIMEOUT_MS,
  RELAY_INFO_PATH,
  RELAY_PATH,
  RELAY_PEER_PATH,
  RELAY_PING,
  RELAY_PONG,
  RELAY_PROTOCOL,
  RELAY_READY,
  RELAY_SUPERSEDED_CODE,
  RELAY_TOKEN_PROTOCOL,
  verifyRelayHostAuth,
  verifyRelayHostFastAuth,
} from "@ramulus/relay-transport";
import { type RawData, WebSocket, WebSocketServer } from "ws";
import { PeerIceHub } from "./peer-ice.ts";
import { RelayPeerSocketHub, relayWebSocketBinaryChannel } from "./peer-relay.ts";
import { RelayPeerDatagramHub } from "./peer-relay-dgram.ts";
import { RelayProvisioning, type RelayProvisioningOptions } from "./provisioning.ts";
import { PushGateway, type PushGatewayOptions } from "./push-gateway.ts";
import { createRelayWebShell } from "./web-shell.ts";
import { WebhookIngress, type WebhookIngressOptions } from "./webhook-ingress.ts";

export interface RelayRoute {
  registrationToken: string;
  accessToken: string;
  /** Optional pinned Ed25519 Host public key (unpadded base64url, 32 raw bytes). */
  hostPublicKey?: string;
}

export interface RelayServerOptions {
  routes?: ReadonlyMap<string, RelayRoute>;
  /** Enables stateless HMAC auto-provisioning (`POST /v1/provision`) without a static routes file. */
  provisioning?: RelayProvisioning | RelayProvisioningOptions | null;
  /** Optional built `@ramulus/web` directory served in zero-install remote-Host mode. */
  webDist?: string | null;
  /** Optional explicit public invite URL advertised in `/v1/info` and `/v1/provision` (e.g. `https://relay.example.com/invite`). */
  publicWebAppUrl?: string | null;
  /** Optional region label advertised in `session.meta` (default `"self-hosted"`). */
  region?: string | null;
  tls?: Pick<ServerOptions, "cert" | "key">;
  /** Passive idle socket reaper timeout (ms). Peers keep alive via client-initiated `"ping"` -> `"pong"`. */
  idleTimeoutMs?: number;
  highWaterMark?: number;
  lowWaterMark?: number;
  hardBufferCap?: number;
  backpressureTimeoutMs?: number;
  hostAuthTimeoutMs?: number;
  pushGateway?: PushGateway | PushGatewayOptions;
  webhookIngress?: WebhookIngress | WebhookIngressOptions;
  /** Optional native UDP Peer Relay listener. Disabled unless a port is supplied. */
  peerRelayUdp?: { host?: string; port: number; webRtc?: boolean } | null;
}

interface ConfiguredRoute {
  registrationToken: Buffer;
  accessToken: Buffer;
  hostPublicKey: string | null;
}

interface DirectionBackpressure {
  paused: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  lastBuffered: number;
  stalledSince: number;
}

interface DeviceLink {
  sid: number;
  owner: Registration;
  device: WebSocket;
  deviceBp: DirectionBackpressure;
  outboundBp: DirectionBackpressure;
  outboundQueue: Uint8Array[];
  outboundQueueBytes: number;
  outboundWriterActive: boolean;
  lastSeen: number;
  closed: boolean;
}

interface Registration {
  registrationKey: string;
  hostId: string;
  socket: WebSocket;
  publicKey: string;
  nextSid: number;
  devices: Map<number, DeviceLink>;
  hostBp: DirectionBackpressure;
  lastSeen: number;
  closed: boolean;
}

const globalSessions = 1024;
const defaultHostAuthTimeoutMs = 5_000;
const defaultBackpressureTimeoutMs = 30_000;
const backpressurePollMs = 15;
const supersededTerminateGraceMs = 1_000;
// Match the bounded writer budget used by DERP.  A device can absorb several
// full Noise records per pump, while the queue and socket high-water marks
// still cap memory for a slow consumer.
const deviceWriteBudgetBytes = 512 * 1024;

function createBackpressureState(): DirectionBackpressure {
  return { paused: false, timer: null, lastBuffered: 0, stalledSince: 0 };
}

function routeTokens(routes: ReadonlyMap<string, RelayRoute>) {
  const configured = new Map<string, ConfiguredRoute>();
  const seen = new Set<string>();
  for (const [hostId, route] of routes) {
    const { registrationToken, accessToken, hostPublicKey } = route;
    if (
      !isRelayHostId(hostId) ||
      !isRelayToken(registrationToken) ||
      !isRelayToken(accessToken) ||
      seen.has(registrationToken) ||
      seen.has(accessToken) ||
      registrationToken === accessToken ||
      (hostPublicKey !== undefined && !/^[A-Za-z0-9_-]{43}$/.test(hostPublicKey))
    ) {
      throw new Error("Invalid or repeated Relay route credentials");
    }
    seen.add(registrationToken);
    seen.add(accessToken);
    configured.set(hostId, {
      registrationToken: Buffer.from(registrationToken),
      accessToken: Buffer.from(accessToken),
      hostPublicKey: hostPublicKey ?? null,
    });
  }
  return configured;
}

function requestToken(request: IncomingMessage): Buffer | null {
  const value = request.headers["sec-websocket-protocol"];
  if (typeof value !== "string") return null;
  const protocols = value.split(",").map((protocol) => protocol.trim());
  const token = protocols
    .find((protocol) => protocol.startsWith(RELAY_TOKEN_PROTOCOL))
    ?.slice(RELAY_TOKEN_PROTOCOL.length);
  return protocols.length === 2 && protocols.includes(RELAY_PROTOCOL) && token && isRelayToken(token)
    ? Buffer.from(token)
    : null;
}

function rawDataToString(data: RawData): string {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  return Buffer.from(data).toString("utf8");
}

function rawDataToUint8Array(data: RawData): Uint8Array<ArrayBuffer> {
  if (Buffer.isBuffer(data)) {
    if (data.buffer instanceof ArrayBuffer) {
      return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    }
    const out = new Uint8Array(data.byteLength);
    out.set(data);
    return out;
  }
  if (Array.isArray(data)) {
    const joined = Buffer.concat(data);
    if (joined.buffer instanceof ArrayBuffer) {
      return new Uint8Array(joined.buffer, joined.byteOffset, joined.byteLength);
    }
    const out = new Uint8Array(joined.byteLength);
    out.set(joined);
    return out;
  }
  return new Uint8Array(data);
}

function normalizePublicWebAppUrl(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Invalid public Web app URL");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("Public Web app URL must use http:// or https://");
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  parsed.pathname = /\/invite$/i.test(cleanPath) ? cleanPath : `${cleanPath}/invite`;
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString();
}

/**
 * Self-hosted Relay server implementing `ramulus-relay-v2`:
 * single persistent Host WebSocket + `sid`-multiplexed Device sessions (zero `role=bridge` sockets)
 * and zero-unsolicited-traffic client-initiated `"ping"` -> `"pong"` keepalives.
 * All Host HTTP bytes remain end-to-end encrypted inside Noise XX and opaque to the Relay.
 */
export function createRelayServer(options: RelayServerOptions = {}) {
  const routes = routeTokens(options.routes ?? new Map());
  const provisioning =
    options.provisioning instanceof RelayProvisioning
      ? options.provisioning
      : options.provisioning
        ? new RelayProvisioning(options.provisioning)
        : null;
  const webShell = options.webDist ? createRelayWebShell(options.webDist) : null;
  const explicitWebAppUrl = normalizePublicWebAppUrl(options.publicWebAppUrl);
  const regionLabel = options.region?.trim() || "self-hosted";
  const idleTimeoutMs = Math.max(100, options.idleTimeoutMs ?? RELAY_IDLE_TIMEOUT_MS);
  const highWaterMark = Math.max(1, options.highWaterMark ?? RELAY_BUFFER_BYTES);
  const lowWaterMark = Math.min(highWaterMark, Math.max(0, options.lowWaterMark ?? Math.floor(highWaterMark / 2)));
  const hardBufferCap = Math.max(
    highWaterMark + RELAY_HOST_FRAME_BYTES,
    options.hardBufferCap ?? RELAY_BUFFER_BYTES * 2,
  );
  const backpressureTimeoutMs = Math.max(50, options.backpressureTimeoutMs ?? defaultBackpressureTimeoutMs);
  const hostAuthTimeoutMs = Math.max(100, options.hostAuthTimeoutMs ?? defaultHostAuthTimeoutMs);

  const pushGateway =
    options.pushGateway instanceof PushGateway ? options.pushGateway : new PushGateway(options.pushGateway);
  const webhookIngress =
    options.webhookIngress instanceof WebhookIngress
      ? options.webhookIngress
      : new WebhookIngress(options.webhookIngress);
  const peerRelayUdpConfig = options.peerRelayUdp ?? null;
  if (
    peerRelayUdpConfig &&
    (!Number.isInteger(peerRelayUdpConfig.port) || peerRelayUdpConfig.port < 0 || peerRelayUdpConfig.port > 65_535)
  ) {
    throw new Error("Invalid Peer Relay UDP port");
  }

  const resolveWebAppUrl = (req: IncomingMessage): string | null => {
    if (explicitWebAppUrl) return explicitWebAppUrl;
    if (!webShell) return null;
    const rawHost = typeof req.headers.host === "string" ? req.headers.host.trim() : "";
    if (!rawHost || /[\s/\\@]/.test(rawHost)) return null;
    const rawProto = typeof req.headers["x-forwarded-proto"] === "string" ? req.headers["x-forwarded-proto"] : "";
    const forwardedProto = rawProto.split(",", 1)[0]?.trim().toLowerCase();
    const proto = forwardedProto === "https" || options.tls ? "https" : "http";
    try {
      return new URL("/invite", `${proto}://${rawHost}`).toString();
    } catch {
      return null;
    }
  };

  const registrations = new Map<string, Registration>();
  let totalDeviceLinks = 0;
  const peerRelayHubs = new Map<string, RelayPeerSocketHub>();
  const peerRelayUdpSocket: UdpSocket | null = peerRelayUdpConfig ? createSocket("udp4") : null;
  let peerRelayUdpBound = false;
  const sendUdp = (bytes: Uint8Array<ArrayBuffer>, address: { address: string; port: number }) => {
    if (
      !peerRelayUdpBound ||
      !peerRelayUdpSocket ||
      peerRelayUdpSocket.getSendQueueSize() + bytes.length > hardBufferCap
    )
      return;
    peerRelayUdpSocket.send(bytes, address.port, address.address, () => {});
  };
  const peerIce = peerRelayUdpSocket && peerRelayUdpConfig?.webRtc ? new PeerIceHub(sendUdp) : null;
  const peerRelayDatagramHub = peerRelayUdpSocket
    ? new RelayPeerDatagramHub({
        resolveTargetHostPublicKey: (hostId, key) => {
          const pin = routes.get(hostId)?.hostPublicKey;
          if (pin) return pin;
          const owner = registrations.get(hostId) ?? registrations.get(`${hostId}:${key}`);
          return owner && !owner.closed && owner.socket.readyState === WebSocket.OPEN ? owner.publicKey : null;
        },
        send: sendUdp,
      })
    : null;
  const peerRelayUdpAddress = (): { host: string; port: number } | null => {
    if (!peerRelayUdpSocket || !peerRelayUdpBound) return null;
    const address = peerRelayUdpSocket.address();
    return { host: address.address, port: address.port };
  };
  if (peerRelayUdpSocket) {
    peerRelayUdpSocket.on("message", (message, remote) => {
      if (message[0] !== 0x52) {
        try {
          peerIce?.receive(message, remote);
        } catch {
          /* Ignore malformed UDP traffic. */
        }
        return;
      }
      void peerRelayDatagramHub
        ?.handleDatagram(message, { address: remote.address, port: remote.port, family: remote.family })
        .catch(() => {});
    });
    peerRelayUdpSocket.on("error", () => {
      // The HTTP/WebSocket Relay remains available if the optional UDP socket fails.
    });
    peerRelayUdpSocket.on("listening", () => {
      peerRelayUdpBound = true;
    });
    peerRelayUdpSocket.on("close", () => {
      peerRelayUdpBound = false;
    });
  }

  const getActiveHostSocket = (registrationKey: string): WebSocket | null => {
    const registration = registrations.get(registrationKey);
    if (!registration || registration.socket.readyState !== WebSocket.OPEN) return null;
    return registration.socket;
  };

  const request = async (req: IncomingMessage, res: ServerResponse) => {
    let pathname = "";
    try {
      pathname = new URL(req.url ?? "", "http://relay.invalid").pathname;
    } catch {
      pathname = "";
    }
    if (req.method === "GET" && pathname === "/healthz") {
      res.writeHead(200, { "cache-control": "no-store", "content-type": "text/plain" }).end("ok");
      return;
    }
    if ((req.method === "GET" || req.method === "HEAD") && pathname === RELAY_INFO_PATH) {
      const webAppUrl = resolveWebAppUrl(req);
      const body = Buffer.from(
        JSON.stringify({
          protocol: RELAY_PROTOCOL,
          provisioning: Boolean(provisioning),
          enrollmentKeyRequired: Boolean(provisioning?.requiresEnrollmentKey),
          webAppAvailable: Boolean(webShell || explicitWebAppUrl),
          webAppUrl,
          region: regionLabel,
          tier: "self_hosted",
          ...(peerRelayUdpBound ? { peerRelayUdp: peerRelayUdpAddress() } : {}),
        }),
        "utf8",
      );
      res.writeHead(200, {
        "cache-control": "no-store",
        "content-type": "application/json; charset=utf-8",
        "content-length": String(body.byteLength),
      });
      if (req.method === "HEAD") res.end();
      else res.end(body);
      return;
    }
    if (provisioning?.handleHttp(req, res, { resolveWebAppUrl })) {
      return;
    }
    if (pushGateway.handleHttp(req, res)) {
      return;
    }
    if (webhookIngress.handleHttp(req, res, getActiveHostSocket)) {
      return;
    }
    try {
      if (webShell && (await webShell.handleHttp(req, res))) return;
    } catch {
      if (!res.headersSent && !res.destroyed) res.writeHead(500).end();
      else if (!res.destroyed) res.destroy();
      return;
    }
    res.writeHead(404).end();
  };

  const server = options.tls ? createTlsServer(options.tls, request) : createServer(request);
  let udpBinding: Promise<void> | undefined;
  if (peerRelayUdpSocket && peerRelayUdpConfig) {
    server.once("listening", () => {
      if (closing) return;
      udpBinding = new Promise<void>((resolve) => {
        const settled = () => {
          peerRelayUdpSocket.off("error", settled);
          peerRelayUdpSocket.off("listening", settled);
          resolve();
        };
        peerRelayUdpSocket.once("error", settled);
        peerRelayUdpSocket.once("listening", settled);
        peerRelayUdpSocket.bind(peerRelayUdpConfig.port, peerRelayUdpConfig.host ?? "127.0.0.1");
      });
    });
  }
  // Process-local totals for opaque session traffic. Count each valid
  // payload once at ingress, before queueing or adding the Host session ID.
  const traffic = { fromDeviceMessages: 0, fromHostMessages: 0, fromDeviceBytes: 0, fromHostBytes: 0 };
  const sockets = new WebSocketServer({
    noServer: true,
    maxPayload: RELAY_HOST_FRAME_BYTES,
    perMessageDeflate: false,
    handleProtocols: () => RELAY_PROTOCOL,
  });

  // Passive dead-socket reaper: checks lastSeen without emitting unsolicited server pings.
  const reaperIntervalMs = Math.min(30_000, Math.max(50, Math.floor(idleTimeoutMs / 2)));
  const idleReaper = setInterval(() => {
    peerRelayDatagramHub?.sweep();
    peerIce?.sweep();
    const cutoff = Date.now() - idleTimeoutMs;
    for (const owner of [...registrations.values()]) {
      if (owner.lastSeen < cutoff) {
        owner.socket.terminate();
        continue;
      }
      for (const link of [...owner.devices.values()]) {
        if (link.lastSeen < cutoff) {
          closeDeviceLink(link, true, "idle_timeout");
        }
      }
    }
  }, reaperIntervalMs).unref();

  function clearBackpressure(bp: DirectionBackpressure) {
    if (bp.timer !== null) {
      clearTimeout(bp.timer);
      bp.timer = null;
    }
    bp.paused = false;
  }

  function resumeDirection(from: WebSocket, bp: DirectionBackpressure) {
    if (bp.timer !== null) {
      clearTimeout(bp.timer);
      bp.timer = null;
    }
    if (!bp.paused) return;
    bp.paused = false;
    if (from.readyState === WebSocket.OPEN) from.resume();
  }

  function monitorBackpressure(
    isAlive: () => boolean,
    from: WebSocket,
    to: WebSocket,
    bp: DirectionBackpressure,
    onStall: () => void,
  ) {
    if (bp.timer !== null) return;
    const poll = () => {
      bp.timer = null;
      if (!isAlive() || from.readyState !== WebSocket.OPEN || to.readyState !== WebSocket.OPEN) {
        bp.paused = false;
        return;
      }
      const buffered = to.bufferedAmount;
      if (buffered <= lowWaterMark) {
        resumeDirection(from, bp);
        return;
      }
      if (buffered < bp.lastBuffered) {
        bp.stalledSince = Date.now();
      }
      bp.lastBuffered = buffered;
      if (Date.now() - bp.stalledSince >= backpressureTimeoutMs) {
        onStall();
        return;
      }
      bp.timer = setTimeout(poll, backpressurePollMs).unref();
    };
    bp.timer = setTimeout(poll, backpressurePollMs).unref();
  }

  function closeDeviceLink(link: DeviceLink, notifyHost: boolean, reason?: string, closeCode?: number) {
    if (link.closed) return;
    link.closed = true;
    peerIce?.disconnect(link);
    clearBackpressure(link.deviceBp);
    clearBackpressure(link.outboundBp);
    link.outboundQueue.length = 0;
    link.outboundQueueBytes = 0;
    if (link.owner.devices.delete(link.sid)) {
      totalDeviceLinks = Math.max(0, totalDeviceLinks - 1);
    }
    if (notifyHost && !link.owner.closed && link.owner.socket.readyState === WebSocket.OPEN) {
      link.owner.socket.send(
        encodeRelayControlMessage({
          type: "session.close",
          sid: link.sid,
          ...(reason ? { reason } : {}),
        }),
        () => {},
      );
    }
    if (link.device.readyState === WebSocket.OPEN || link.device.readyState === WebSocket.CONNECTING) {
      if (closeCode !== undefined) {
        try {
          link.device.close(closeCode, reason ?? "closed");
        } catch {
          link.device.terminate();
        }
      } else {
        link.device.terminate();
      }
    }
  }

  function teardownHostDevices(owner: Registration) {
    clearBackpressure(owner.hostBp);
    for (const link of [...owner.devices.values()]) {
      closeDeviceLink(link, false, "host_offline", RELAY_HOST_OFFLINE_CODE);
    }
  }

  function supersedeControlSocket(previous: Registration) {
    previous.closed = true;
    webhookIngress.onHostDisconnected(previous.registrationKey, previous.socket);
    teardownHostDevices(previous);
    if (previous.socket.readyState === WebSocket.OPEN || previous.socket.readyState === WebSocket.CONNECTING) {
      try {
        previous.socket.close(RELAY_SUPERSEDED_CODE, "superseded");
      } catch {
        previous.socket.terminate();
        return;
      }
      setTimeout(() => {
        if (previous.socket.readyState !== WebSocket.CLOSED) previous.socket.terminate();
      }, supersededTerminateGraceMs).unref();
    }
  }

  function forwardToPeer(
    isAlive: () => boolean,
    from: WebSocket,
    to: WebSocket,
    bp: DirectionBackpressure,
    wire: Uint8Array,
    onFatal: () => void,
  ) {
    if (to.readyState !== WebSocket.OPEN) {
      onFatal();
      return;
    }
    if (to.bufferedAmount + wire.byteLength > hardBufferCap) {
      onFatal();
      return;
    }
    to.send(wire, { binary: true }, (error) => {
      if (error) {
        onFatal();
        return;
      }
      if (bp.paused && to.readyState === WebSocket.OPEN && to.bufferedAmount <= lowWaterMark) {
        resumeDirection(from, bp);
      }
    });
    if (to.bufferedAmount >= highWaterMark) {
      if (!bp.paused) {
        bp.paused = true;
        bp.lastBuffered = to.bufferedAmount;
        bp.stalledSince = Date.now();
        from.pause();
      }
      monitorBackpressure(isAlive, from, to, bp, onFatal);
    }
  }

  /**
   * Forwards a Host frame to one Device without ever pausing the shared Host control WebSocket.
   * Each Device tracks its own outbound stall monitor so one slow Device cannot deadlock siblings or pings.
   */
  function pumpDevice(link: DeviceLink) {
    const to = link.device;
    const bp = link.outboundBp;
    if (link.outboundWriterActive) return;
    link.outboundWriterActive = true;
    try {
      let written = 0;
      while (!link.closed && link.outboundQueue.length > 0 && to.readyState === WebSocket.OPEN) {
        const next = link.outboundQueue[0];
        if (!next) break;
        const buffered = to.bufferedAmount;
        // Do not turn the queue into an unbounded socket backlog. Let the
        // monitor resume us after the peer drains below lowWaterMark.
        if (written > 0 && buffered >= highWaterMark) {
          bp.paused = true;
          bp.lastBuffered = buffered;
          bp.stalledSince ||= Date.now();
          break;
        }
        if (written > 0 && written + next.byteLength > deviceWriteBudgetBytes) {
          // Yield between bounded writer budgets even when ws has already
          // handed the previous batch to the kernel and reports no backlog.
          // This avoids a needless 15 ms poll delay on fast links.
          queueMicrotask(() => {
            if (!link.closed && !bp.paused && to.readyState === WebSocket.OPEN) pumpDevice(link);
          });
          break;
        }
        link.outboundQueue.shift();
        link.outboundQueueBytes = Math.max(0, link.outboundQueueBytes - next.byteLength);
        written += next.byteLength;
        try {
          // ws preserves call order. Do not await one callback before issuing
          // the next frame. Waiting here reduced the effective send window to
          // a single frame even when the socket had ample capacity.
          to.send(next, { binary: true }, (error) => {
            if (error) closeDeviceLink(link, true, "device_write_stalled");
          });
        } catch {
          closeDeviceLink(link, true, "device_write_stalled");
          break;
        }
      }
    } finally {
      link.outboundWriterActive = false;
      if (bp.paused && bp.timer === null && !link.closed && to.readyState === WebSocket.OPEN) {
        const poll = () => {
          bp.timer = null;
          if (link.closed || link.owner.closed || to.readyState !== WebSocket.OPEN) {
            bp.paused = false;
            return;
          }
          const buffered = to.bufferedAmount;
          if (buffered <= lowWaterMark) {
            bp.paused = false;
            bp.stalledSince = 0;
            pumpDevice(link);
            return;
          }
          if (buffered < bp.lastBuffered) bp.stalledSince = Date.now();
          bp.lastBuffered = buffered;
          if (Date.now() - bp.stalledSince >= backpressureTimeoutMs) {
            closeDeviceLink(link, true, "device_write_stalled");
            return;
          }
          bp.timer = setTimeout(poll, backpressurePollMs).unref();
        };
        bp.timer = setTimeout(poll, backpressurePollMs).unref();
      }
    }
  }

  function forwardToDevice(link: DeviceLink, wire: Uint8Array) {
    const to = link.device;
    if (to.readyState !== WebSocket.OPEN) {
      closeDeviceLink(link, true, "device_write_stalled");
      return;
    }
    if (to.bufferedAmount + link.outboundQueueBytes + wire.byteLength > hardBufferCap) {
      closeDeviceLink(link, true, "device_write_stalled");
      return;
    }
    const bp = link.outboundBp;
    link.outboundQueue.push(wire);
    link.outboundQueueBytes += wire.byteLength;
    pumpDevice(link);

    if (to.bufferedAmount >= highWaterMark) {
      if (!bp.paused) {
        bp.paused = true;
        bp.lastBuffered = to.bufferedAmount;
        bp.stalledSince = Date.now();
      }
      if (bp.timer === null) {
        const poll = () => {
          bp.timer = null;
          if (link.closed || link.owner.closed || to.readyState !== WebSocket.OPEN) {
            bp.paused = false;
            return;
          }
          const buffered = to.bufferedAmount;
          if (buffered <= lowWaterMark) {
            bp.paused = false;
            return;
          }
          if (buffered < bp.lastBuffered) {
            bp.stalledSince = Date.now();
          }
          bp.lastBuffered = buffered;
          if (Date.now() - bp.stalledSince >= backpressureTimeoutMs) {
            closeDeviceLink(link, true, "device_write_stalled");
            return;
          }
          bp.timer = setTimeout(poll, backpressurePollMs).unref();
        };
        bp.timer = setTimeout(poll, backpressurePollMs).unref();
      }
    }
  }

  function registerHost(
    registrationKey: string,
    hostId: string,
    pinnedPublicKey: string | null,
    socket: WebSocket,
    req: IncomingMessage,
  ) {
    const nonce = randomBytes(32).toString("base64url");
    let settled = false;
    const authTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.close(RELAY_AUTH_FAILED_CODE, "auth timeout");
    }, hostAuthTimeoutMs).unref();

    const failAuth = (reason: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(authTimer);
      socket.close(RELAY_AUTH_FAILED_CODE, reason);
    };

    const onCloseBeforeAuth = () => {
      settled = true;
      clearTimeout(authTimer);
    };
    socket.once("close", onCloseBeforeAuth);

    const activateHost = (verifiedKey: string) => {
      if (settled || socket.readyState !== WebSocket.OPEN) return;
      if (pinnedPublicKey && pinnedPublicKey !== verifiedKey) {
        failAuth("host key mismatch");
        return;
      }
      const existing = registrations.get(registrationKey);
      if (existing && existing.publicKey !== verifiedKey) {
        failAuth("host key mismatch");
        return;
      }
      settled = true;
      clearTimeout(authTimer);
      socket.off("close", onCloseBeforeAuth);

      const owner: Registration = {
        registrationKey,
        hostId,
        socket,
        publicKey: verifiedKey,
        nextSid: 1,
        devices: new Map(),
        hostBp: createBackpressureState(),
        lastSeen: Date.now(),
        closed: false,
      };
      registrations.set(registrationKey, owner);
      if (existing) supersedeControlSocket(existing);

      socket.on("message", (msgRaw, msgBinary) => {
        owner.lastSeen = Date.now();
        if (msgBinary) {
          const bytes = rawDataToUint8Array(msgRaw);
          const decoded = decodeSessionFrame(bytes);
          if (!decoded) {
            socket.terminate();
            return;
          }
          const link = owner.devices.get(decoded.sid);
          if (!link) {
            if (socket.readyState === WebSocket.OPEN) {
              socket.send(
                encodeRelayControlMessage({
                  type: "session.close",
                  sid: decoded.sid,
                  reason: "session_unknown",
                }),
                () => {},
              );
            }
            return;
          }
          // Do NOT update `link.lastSeen` on Host->Device traffic so idleReaper still detects half-open dead Devices.
          traffic.fromHostMessages++;
          traffic.fromHostBytes += decoded.payload.byteLength;
          forwardToDevice(link, decoded.payload);
          return;
        }

        const text = rawDataToString(msgRaw);
        if (text === RELAY_PING) {
          if (socket.readyState === WebSocket.OPEN) {
            socket.send(RELAY_PONG, (err) => {
              if (err) socket.terminate();
            });
          }
          return;
        }
        if (text === RELAY_PONG) return;

        if (!text.startsWith(RELAY_CTRL_PREFIX)) {
          socket.terminate();
          return;
        }
        const controlMessage = parseRelayControlMessage(text);
        if (!controlMessage) return;
        if (controlMessage.type === "peer.ice" || controlMessage.type === "peer.ice.close") {
          const link = owner.devices.get(controlMessage.sid);
          if (link && !link.closed && !owner.closed && peerRelayUdpBound) peerIce?.register(link, controlMessage);
          return;
        }
        if (controlMessage.type === "session.close") {
          const link = owner.devices.get(controlMessage.sid);
          if (link) closeDeviceLink(link, false, controlMessage.reason ?? "host_closed");
          return;
        }
        webhookIngress.handleControlMessage(registrationKey, socket, controlMessage);
      });

      socket.once("close", () => {
        owner.closed = true;
        if (registrations.get(registrationKey) === owner) registrations.delete(registrationKey);
        webhookIngress.onHostDisconnected(registrationKey, socket);
        teardownHostDevices(owner);
      });

      socket.send(RELAY_READY);
      const webAppUrl = resolveWebAppUrl(req);
      socket.send(
        encodeRelayControlMessage({
          type: "session.meta",
          ...(peerRelayUdpBound && peerRelayDatagramHub
            ? { peerRelayUdpKey: peerRelayDatagramHub.publicKey, peerRelayIce: !!peerIce }
            : {}),
          region: regionLabel,
          tier: "self_hosted",
          quotaState: "ok",
          ...(webAppUrl ? { webAppUrl } : {}),
        }),
      );
      webhookIngress.onHostConnected(registrationKey, socket);
    };

    const startChallengeFlow = () => {
      if (settled || socket.readyState !== WebSocket.OPEN) return;
      socket.once("message", (raw, binary) => {
        if (settled) return;
        if (binary) {
          failAuth("invalid host auth");
          return;
        }
        const message = rawDataToString(raw);
        void verifyRelayHostAuth(hostId, nonce, message)
          .then((verifiedKey) => {
            if (settled || socket.readyState !== WebSocket.OPEN) return;
            if (!verifiedKey) {
              failAuth("invalid host signature");
              return;
            }
            activateHost(verifiedKey);
          })
          .catch(() => failAuth("invalid host auth"));
      });
      socket.send(`${RELAY_CHALLENGE_PREFIX}${nonce}`);
    };

    // Optional 0-extra-RTT Host fast authentication via signed timestamp header; falls back cleanly to challenge.
    const rawFastAuth = req.headers[RELAY_HOST_AUTH_HEADER];
    const fastAuthHeader = typeof rawFastAuth === "string" ? rawFastAuth : null;
    if (fastAuthHeader) {
      void verifyRelayHostFastAuth(hostId, fastAuthHeader)
        .then((verifiedKey) => {
          if (settled || socket.readyState !== WebSocket.OPEN) return;
          if (verifiedKey) activateHost(verifiedKey);
          else startChallengeFlow();
        })
        .catch(() => startChallengeFlow());
      return;
    }

    startChallengeFlow();
  }

  function openDevice(owner: Registration, device: WebSocket) {
    let sid = owner.nextSid;
    let attempts = 0;
    while (owner.devices.has(sid) && attempts < RELAY_HOST_SESSIONS + 2) {
      sid = sid >= 0x7ffffff0 ? 1 : sid + 1;
      attempts++;
    }
    if (owner.devices.has(sid)) {
      device.close(RELAY_HOST_OFFLINE_CODE, "host_session_limit");
      return;
    }
    owner.nextSid = sid >= 0x7ffffff0 ? 1 : sid + 1;

    const link: DeviceLink = {
      sid,
      owner,
      device,
      deviceBp: createBackpressureState(),
      outboundBp: createBackpressureState(),
      outboundQueue: [],
      outboundQueueBytes: 0,
      outboundWriterActive: false,
      lastSeen: Date.now(),
      closed: false,
    };
    owner.devices.set(sid, link);
    totalDeviceLinks++;

    let sessionOpened = false;
    const earlyFrames: Uint8Array[] = [];

    const forwardDevicePayload = (payload: Uint8Array) => {
      traffic.fromDeviceMessages++;
      traffic.fromDeviceBytes += payload.byteLength;
      const tagged = encodeSessionFrame(sid, payload);
      forwardToPeer(
        () => !owner.closed && !link.closed,
        device,
        owner.socket,
        link.deviceBp,
        tagged,
        () => closeDeviceLink(link, true, "host_write_stalled"),
      );
    };

    device.once("close", () => closeDeviceLink(link, true, "device_disconnected"));
    device.on("message", (raw, binary) => {
      const now = Date.now();
      // Do NOT update `owner.lastSeen` on Device traffic so idleReaper still detects half-open dead Hosts.
      link.lastSeen = now;
      if (!binary) {
        const text = rawDataToString(raw);
        if (text === RELAY_PING) {
          if (device.readyState === WebSocket.OPEN) {
            device.send(RELAY_PONG, (err) => {
              if (err) closeDeviceLink(link, true, "device_pong_failed");
            });
          }
          return;
        }
        if (text === RELAY_PONG) return;
        closeDeviceLink(link, true, "invalid_device_text");
        return;
      }

      const payload = rawDataToUint8Array(raw);
      if (payload.byteLength === 0 || payload.byteLength > RELAY_FRAME_BYTES) {
        closeDeviceLink(link, true, "invalid_device_frame");
        return;
      }
      if (!sessionOpened) {
        // Buffer up to 4 early frames arriving before `session.open` flush completes.
        if (earlyFrames.length >= 4) {
          closeDeviceLink(link, true, "early_frame_overflow");
          return;
        }
        earlyFrames.push(payload.slice());
        return;
      }
      forwardDevicePayload(payload);
    });

    owner.socket.send(encodeRelayControlMessage({ type: "session.open", sid }), (error) => {
      if (error) {
        closeDeviceLink(link, false, "host_offline", RELAY_HOST_OFFLINE_CODE);
        return;
      }
      sessionOpened = true;
      for (const buffered of earlyFrames.splice(0)) {
        if (link.closed || owner.closed) return;
        forwardDevicePayload(buffered);
      }
      if (!link.closed && device.readyState === WebSocket.OPEN) {
        device.send(RELAY_READY);
      }
    });
  }

  let closing: Promise<void> | null = null;
  server.on("upgrade", (request, socket, head) => {
    let url: URL;
    try {
      url = new URL(request.url ?? "", "http://relay.invalid");
    } catch {
      socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      return;
    }
    const fail = (status: string) => socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
    if (closing) return fail("503 Service Unavailable");
    const isPeerRelay = url.pathname === RELAY_PEER_PATH;
    if (!isPeerRelay && url.pathname !== RELAY_PATH) return fail("404 Not Found");
    const hostId = url.searchParams.get("host") ?? "";
    const role = url.searchParams.get("role");
    const endpoint = url.searchParams.get("endpoint");
    const expectedKeys = isPeerRelay ? ["host", "role", "endpoint"] : ["host", "role"];
    if (
      [...url.searchParams.keys()].sort().join("\0") !== expectedKeys.sort().join("\0") ||
      (isPeerRelay
        ? role !== "peer" || (endpoint !== "source" && endpoint !== "target")
        : role !== "host" && role !== "device")
    ) {
      return fail("400 Bad Request");
    }
    const token = requestToken(request);
    if (!token) return fail("403 Forbidden");

    let registrationKey: string | null = null;
    let pinnedPublicKey: string | null = null;

    const staticRoute = routes.get(hostId);
    if (staticRoute) {
      const expected = role === "host" ? staticRoute.registrationToken : staticRoute.accessToken;
      if (token.length === expected.length && timingSafeEqual(token, expected)) {
        registrationKey = hostId;
        pinnedPublicKey = staticRoute.hostPublicKey;
      }
    }
    if (!registrationKey && provisioning) {
      const dynamic = provisioning.verifyToken(hostId, role === "host" ? "host" : "device", token);
      if (dynamic) {
        registrationKey = dynamic.registrationKey;
        pinnedPublicKey = dynamic.hostPublicKey;
      }
    }
    if (!registrationKey) {
      return fail("403 Forbidden");
    }

    if (isPeerRelay) {
      if (!pinnedPublicKey) return fail("403 Forbidden");
      const peerRegistrationKey = registrationKey;
      const peerHostPublicKey = pinnedPublicKey;
      sockets.handleUpgrade(request, socket, head, (webSocket) => {
        webSocket.on("error", () => webSocket.terminate());
        const channel = relayWebSocketBinaryChannel(webSocket);
        const hub =
          peerRelayHubs.get(peerRegistrationKey) ??
          (() => {
            const created = new RelayPeerSocketHub(peerHostPublicKey);
            peerRelayHubs.set(peerRegistrationKey, created);
            return created;
          })();
        const onHello = (raw: RawData, binary: boolean) => {
          if (binary) {
            webSocket.close(1008, "Peer Relay hello required");
            return;
          }
          let parsed: unknown;
          try {
            parsed = JSON.parse(rawDataToString(raw));
          } catch {
            webSocket.close(1008, "Invalid Peer Relay hello");
            return;
          }
          if (!parsed || typeof parsed !== "object" || (parsed as { type?: unknown }).type !== "peer-relay.hello") {
            webSocket.close(1008, "Invalid Peer Relay hello");
            return;
          }
          const hello = parsed as { type: "peer-relay.hello"; endpoint?: unknown; descriptor?: unknown };
          if (hello.endpoint !== endpoint) {
            webSocket.close(1008, "Peer Relay endpoint mismatch");
            return;
          }
          const descriptor = PeerRelayDescriptor.safeParse(hello.descriptor);
          if (!descriptor.success || descriptor.data.targetHostId !== hostId || descriptor.data.transport === "udp") {
            webSocket.close(1008, "Invalid Peer Relay descriptor");
            return;
          }
          void hub
            .acceptHello(channel, { descriptor: descriptor.data, endpoint: endpoint as "source" | "target" })
            .then((result) => {
              webSocket.off("message", onHello);
              if (result.status === "rejected") webSocket.close(1008, "Peer Relay admission rejected");
            })
            .catch(() => webSocket.close(1011, "Peer Relay admission failed"));
        };
        webSocket.once("message", onHello);
        webSocket.once("close", () => {
          webSocket.off("message", onHello);
          hub.drop(channel);
        });
      });
      return;
    }

    const owner = registrations.get(registrationKey);
    if (role === "device" && (!owner || owner.socket.readyState !== WebSocket.OPEN)) {
      return fail("503 Service Unavailable");
    }
    if (
      role === "device" &&
      owner &&
      (totalDeviceLinks >= globalSessions || owner.devices.size >= RELAY_HOST_SESSIONS)
    ) {
      return fail("429 Too Many Requests");
    }
    sockets.handleUpgrade(request, socket, head, (webSocket) => {
      webSocket.on("error", () => webSocket.terminate());
      if (role === "host") registerHost(registrationKey, hostId, pinnedPublicKey, webSocket, request);
      else if (role === "device" && owner) openDevice(owner, webSocket);
    });
  });

  return {
    server,
    sessionTraffic: () => ({ ...traffic }),
    webhookIngress,
    peerRelayUdp: peerRelayUdpSocket,
    peerRelayDatagramHub,
    peerIce,
    close(): Promise<void> {
      closing ??= new Promise<void>((resolve, reject) => {
        clearInterval(idleReaper);
        webhookIngress.close();
        peerRelayDatagramHub?.close();
        peerIce?.close();
        const udpClosed = Promise.resolve(udpBinding).then(() => {
          if (!peerRelayUdpSocket || !peerRelayUdpBound) return;
          return new Promise<void>((done) => peerRelayUdpSocket.close(done));
        });
        for (const hub of peerRelayHubs.values()) hub.close();
        peerRelayHubs.clear();
        for (const owner of [...registrations.values()]) teardownHostDevices(owner);
        registrations.clear();
        for (const socket of sockets.clients) socket.terminate();
        sockets.close();
        const serverClosed = !server.listening
          ? Promise.resolve()
          : new Promise<void>((done, fail) => {
              server.close((error) => (error ? fail(error) : done()));
            });
        void Promise.all([udpClosed, serverClosed]).then(() => resolve(), reject);
      });
      return closing;
    },
  };
}
