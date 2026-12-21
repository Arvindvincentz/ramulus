import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { CompanionRoutes, HostRoute } from "@ramulus/core";
import {
  importRelayKey,
  isRelayToken,
  RELAY_INFO_PATH,
  relayHttpOrigin,
  relayPublicKey,
  signNoiseIkAdvertisement,
  startRelayHost,
} from "@ramulus/relay-transport";
import type { DaemonMediaRelayStatusNotify } from "../computer/ipc-client.ts";
import type { HostInstance } from "../host.ts";
import { createDirectSessions, type RelayPeer } from "./direct.ts";
import { configuredPeerUdpEndpoint } from "./peer-udp.ts";
import { loadOrCreateRelayKey } from "./relay-key.ts";

export function isRustRelayMuxEnabled(host: HostInstance, env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.RAMULUS_RUST_RELAY_MUX !== "1") return false;
  const ipc = host.computer?.ipc;
  if (!ipc || !ipc.isConnected()) return false;
  return Boolean(ipc.helloInfo()?.capabilities?.media?.relayMux && typeof ipc.mediaRelayConfigure === "function");
}

const internalRelayWebhookRequests = new WeakSet<Request>();

/** Marks an internal Hono `Request` originating from RelayWebhookBridge so `/api/hooks/public/:publicHookId` accepts it. */
export function markInternalRelayWebhookRequest(req: Request): Request {
  internalRelayWebhookRequests.add(req);
  return req;
}

export function isInternalRelayWebhookRequest(req: Request): boolean {
  return internalRelayWebhookRequests.has(req);
}

export function configuredDirectRoutes(env: NodeJS.ProcessEnv): HostRoute[] {
  const entries = [
    { envName: "RAMULUS_LAN_ORIGIN", kind: "lan" as const, origin: env.RAMULUS_LAN_ORIGIN?.trim() },
    { envName: "RAMULUS_TAILSCALE_ORIGIN", kind: "tailscale" as const, origin: env.RAMULUS_TAILSCALE_ORIGIN?.trim() },
  ];
  const out: HostRoute[] = [];
  for (const entry of entries) {
    if (!entry.origin) continue;
    const parsed = HostRoute.safeParse({ kind: entry.kind, origin: entry.origin });
    if (parsed.success) {
      out.push(parsed.data);
    } else {
      console.warn(
        `[host] Ignoring invalid ${entry.envName} (${entry.origin}): ${parsed.error.issues[0]?.message ?? "invalid route"}`,
      );
    }
  }
  return out;
}

async function probeRelayWebAppUrl(relayUrl: string, signal: AbortSignal): Promise<string | null> {
  let infoUrl: URL;
  try {
    infoUrl = new URL(RELAY_INFO_PATH, relayHttpOrigin(relayUrl));
  } catch {
    return null;
  }
  try {
    const res = await fetch(infoUrl, {
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(3_000)]),
    });
    if (!res.ok) return null;
    const data = (await res.json().catch(() => null)) as { webAppAvailable?: unknown; webAppUrl?: unknown } | null;
    if (typeof data?.webAppUrl === "string" && /^https?:\/\//i.test(data.webAppUrl.trim())) {
      return data.webAppUrl.trim();
    }
    if (data?.webAppAvailable === true) {
      return new URL("/invite", relayHttpOrigin(relayUrl)).toString();
    }
    return null;
  } catch {
    return null;
  }
}

export async function startConfiguredRelay(
  host: HostInstance,
  env: NodeJS.ProcessEnv = process.env,
  fetch: (request: Request, peer?: RelayPeer) => Response | Promise<Response>,
) {
  const envUrl = env.RAMULUS_RELAY_URL?.trim();
  const additionalRelayUrls = [
    ...new Set(
      (env.RAMULUS_RELAY_ADDITIONAL_URLS ?? "")
        .split(",")
        .map((v) => v.trim())
        .filter(Boolean),
    ),
  ];
  const envRegistration = env.RAMULUS_RELAY_REGISTRATION_TOKEN?.trim();
  const envAccess = env.RAMULUS_RELAY_ACCESS_TOKEN?.trim();

  let relayUrl: string | undefined;
  let registrationToken: string | undefined;
  let accessToken: string | undefined;

  if (envUrl || envRegistration || envAccess) {
    relayUrl = envUrl;
    registrationToken = envRegistration;
    accessToken = envAccess;
  } else {
    const persisted = host.remoteAccess?.getRelayRuntimeConfig();
    if (!persisted) return null;
    relayUrl = persisted.relayUrl;
    registrationToken = persisted.registrationToken;
    accessToken = persisted.accessToken;
  }

  if (
    !relayUrl ||
    !registrationToken ||
    !accessToken ||
    registrationToken === accessToken ||
    !isRelayToken(registrationToken) ||
    !isRelayToken(accessToken)
  ) {
    throw new Error("Relay requires a valid WSS/loopback-WS URL and distinct 32–128 char URL-safe tokens");
  }
  const privateKey = await loadOrCreateRelayKey(host.config.dataDir);
  const noiseIk = await signNoiseIkAdvertisement(importRelayKey(privateKey), host.hostId);
  const route = HostRoute.parse({
    kind: "relay",
    origin: relayUrl,
    hostPublicKey: relayPublicKey(privateKey),
    accessToken,
  });
  if (route.kind !== "relay") throw new Error("Expected a Relay route");
  const peerRelayUdpEndpoint = configuredPeerUdpEndpoint(env.RAMULUS_RELAY_PEER_UDP_ENDPOINT);
  const additionalRoutes = additionalRelayUrls.map((origin) => {
    const extra = HostRoute.parse({
      kind: "relay",
      origin,
      hostPublicKey: route.hostPublicKey,
      accessToken,
    });
    if (extra.kind !== "relay") throw new Error("Expected a Relay route");
    return extra;
  });
  const relayRoutes = [route, ...additionalRoutes.filter((candidate) => candidate.origin !== route.origin)];
  let disposed = false;
  const infoAbort = new AbortController();
  let discoveredWebAppUrl: string | null = env.RAMULUS_RELAY_WEB_APP_URL?.trim() || null;
  host.remoteAccess?.setRelayStatus({
    state: "connecting",
    connected: false,
    error: null,
    hostPublicKey: route.hostPublicKey,
    ...(discoveredWebAppUrl ? { webAppUrl: discoveredWebAppUrl } : {}),
  });
  const listHooks = () => host.companion.listPublicHooks?.() ?? [];
  let lastNotifiedConnected: boolean | null = null;
  let lastNotifiedEdge: string | null = null;
  const direct = createDirectSessions(
    host,
    privateKey,
    fetch,
    noiseIk,
    peerRelayUdpEndpoint,
    env.RAMULUS_RELAY_PEER_WEBRTC === "1",
  );
  // Canary Rust RelayMux (`RAMULUS_RUST_RELAY_MUX=1`): offloads Noise XX + 9-byte RelayMux
  // + 4-tier pre-encryption priority scheduling + zero-UDS-copy media streaming into `ramulus-computer`,
  // while routing loopback traffic through an ephemeral `relayApp`-backed HTTP bridge so Relay auth,
  // compression, NAT traversal (`directOffer`/`directIce`), and verified `relayPeer` context remain intact!
  if (isRustRelayMuxEnabled(host, env) && host.config.port > 0 && relayRoutes.length === 1) {
    const ipc = host.computer.ipc;
    const relayBridge = createServer((req: IncomingMessage, res: ServerResponse) => {
      const method = req.method ?? "GET";
      const url = `http://127.0.0.1${req.url ?? "/"}`;
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (v === undefined) continue;
        const lower = k.toLowerCase();
        if (
          lower === "x-ramulus-relay-peer-key" ||
          lower === "cookie" ||
          lower === "forwarded" ||
          lower.startsWith("x-forwarded-")
        )
          continue;
        headers.set(k, Array.isArray(v) ? v.join(", ") : v);
      }
      const peerKey =
        typeof req.headers["x-ramulus-relay-peer-key"] === "string"
          ? req.headers["x-ramulus-relay-peer-key"].trim()
          : "";
      const ac = new AbortController();
      req.once("close", () => ac.abort());
      const hasBody = method !== "GET" && method !== "HEAD";
      const body = hasBody
        ? new ReadableStream<Uint8Array>({
            start(controller) {
              req.on("data", (chunk: Buffer) =>
                controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)),
              );
              req.once("end", () => controller.close());
              req.once("error", (err) => controller.error(err));
            },
            cancel() {
              req.destroy();
            },
          })
        : null;
      const webReq = new Request(url, {
        method,
        headers,
        body,
        signal: ac.signal,
        ...(hasBody ? ({ duplex: "half" } as RequestInit) : {}),
      });
      void Promise.resolve(peerKey ? direct.fetch(webReq, peerKey) : fetch(webReq))
        .then(async (webRes) => {
          const outHeaders: Record<string, string> = {};
          webRes.headers.forEach((v, k) => {
            outHeaders[k] = v;
          });
          res.writeHead(webRes.status, webRes.statusText, outHeaders);
          if (!webRes.body) {
            res.end();
            return;
          }
          const reader = webRes.body.getReader();
          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              if (!res.write(value)) {
                await once(res, "drain");
              }
            }
          } finally {
            reader.releaseLock();
            res.end();
          }
        })
        .catch(() => {
          if (!res.headersSent) res.writeHead(502).end();
          else res.destroy();
        });
    });
    relayBridge.listen(0, "127.0.0.1");
    await once(relayBridge, "listening");
    const bridgeAddr = relayBridge.address();
    const bridgePort = typeof bridgeAddr === "object" && bridgeAddr ? bridgeAddr.port : host.config.port;
    const localHttpOrigin = `http://127.0.0.1:${bridgePort}`;
    let lastStatus: DaemonMediaRelayStatusNotify = {
      enabled: true,
      state: "connecting",
      connected: false,
      error: null,
      hostPublicKey: route.hostPublicKey,
      edgeRegion: null,
      edgeRttMs: null,
      tier: null,
      quotaState: null,
      quotaResetAt: null,
      webAppUrl: discoveredWebAppUrl,
      activeSessions: 0,
      activeStreams: 0,
      directMediaFramesForwarded: 0,
    };

    const applyRustStatus = (snapshot: DaemonMediaRelayStatusNotify) => {
      if (disposed || snapshot.state === "closed") return;
      lastStatus = snapshot;
      if (snapshot.webAppUrl && !discoveredWebAppUrl) {
        discoveredWebAppUrl = snapshot.webAppUrl;
      }
      const mappedState = snapshot.state === "connected" ? "connected" : "connecting";
      host.remoteAccess?.setRelayStatus({
        state: mappedState,
        connected: snapshot.connected,
        error: snapshot.error,
        hostPublicKey: route.hostPublicKey,
        ...(discoveredWebAppUrl ? { webAppUrl: discoveredWebAppUrl } : {}),
        ...(snapshot.edgeRegion !== null ? { edgeRegion: snapshot.edgeRegion } : {}),
        ...(snapshot.edgeRttMs !== null ? { edgeRttMs: snapshot.edgeRttMs } : {}),
        ...(snapshot.tier !== null ? { tier: snapshot.tier } : {}),
        ...(snapshot.quotaState !== null ? { quotaState: snapshot.quotaState } : {}),
        ...(snapshot.quotaResetAt !== null ? { quotaResetAt: snapshot.quotaResetAt } : {}),
      });
      const nextEdge = snapshot.edgeRegion ?? null;
      if (snapshot.connected !== lastNotifiedConnected || (snapshot.connected && nextEdge !== lastNotifiedEdge)) {
        lastNotifiedConnected = snapshot.connected;
        lastNotifiedEdge = nextEdge;
        host.cloudAccount?.notifyRoutesChanged();
      }
      if (snapshot.connected && !discoveredWebAppUrl) {
        void probeRelayWebAppUrl(relayUrl, infoAbort.signal).then((webAppUrl) => {
          if (disposed || !webAppUrl) return;
          discoveredWebAppUrl = webAppUrl;
          host.remoteAccess?.setRelayStatus({ webAppUrl });
        });
      }
    };

    ipc.on("media.relay.status", applyRustStatus);
    const configurePayload = (hooks = listHooks()) => ({
      enabled: true,
      relayUrl,
      hostId: host.hostId,
      registrationToken,
      privateKey,
      localHttpOrigin,
      entitlementsJwt: host.cloudAccount?.getEntitlementsJwt() ?? null,
      publicHooks: hooks.map((h) => ({ publicHookId: h.publicHookId, offlinePolicy: h.offlinePolicy })),
    });
    const initialStatus = await ipc.mediaRelayConfigure(configurePayload(), infoAbort.signal);
    applyRustStatus(initialStatus);

    const unsub = host.repo.subscribe((ev) => {
      if (
        ev.type === "companion.trigger.upserted" ||
        ev.type === "companion.removed" ||
        ev.type === "companion.defaults.updated"
      ) {
        void ipc.mediaRelayConfigure(configurePayload(listHooks()), AbortSignal.timeout(3_000)).catch(() => {});
      }
    });

    const rustConnector = {
      get connected() {
        return lastStatus.connected;
      },
      get state() {
        return lastStatus.state as "connecting" | "connected" | "reconnecting" | "closed";
      },
      get lastError() {
        return lastStatus.error;
      },
      route,
      syncPublicHooks(hooks: ReturnType<typeof listHooks>) {
        void ipc.mediaRelayConfigure(configurePayload(hooks), AbortSignal.timeout(3_000)).catch(() => {});
      },
      async probeNow(_timeoutMs = 3_000) {
        if (disposed) return false;
        const st = await ipc
          .mediaRelayConfigure(configurePayload(listHooks()), AbortSignal.timeout(3_000))
          .catch(() => null);
        return Boolean(st?.connected);
      },
      async close() {
        disposed = true;
        infoAbort.abort();
        unsub();
        ipc.off("media.relay.status", applyRustStatus);
        await Promise.all([
          ipc
            .mediaRelayConfigure(
              {
                enabled: false,
                relayUrl,
                hostId: host.hostId,
                registrationToken,
                privateKey,
                localHttpOrigin,
              },
              AbortSignal.timeout(2_000),
            )
            .catch(() => {}),
          direct.close(),
          new Promise<void>((resolve) => relayBridge.close(() => resolve())),
        ]);
      },
    };
    if (host.setRelayRoutes) host.setRelayRoutes(relayRoutes);
    else host.setRelayRoute(route);
    return rustConnector;
  }

  const connector = startRelayHost({
    relayUrl,
    hostId: host.hostId,
    registrationToken,
    privateKey,
    fetch: direct.fetch,
    allowSmallUploadCredits: () => host.remoteAccess?.isFreeRelayTier?.() === false,
    publicHooks: listHooks(),
    getEntitlementsJwt: () => host.cloudAccount?.getEntitlementsJwt() ?? null,
    onStateChange: (snapshot) => {
      if (disposed) return;
      if (snapshot.state === "closed") return;
      if (snapshot.webAppUrl && !discoveredWebAppUrl) {
        discoveredWebAppUrl = snapshot.webAppUrl;
      }
      host.remoteAccess?.setRelayStatus({
        state: snapshot.state,
        connected: snapshot.connected,
        error: snapshot.error,
        hostPublicKey: route.hostPublicKey,
        ...(discoveredWebAppUrl ? { webAppUrl: discoveredWebAppUrl } : {}),
        ...(snapshot.edgeRegion !== undefined ? { edgeRegion: snapshot.edgeRegion } : {}),
        ...(snapshot.edgeRttMs !== undefined ? { edgeRttMs: snapshot.edgeRttMs } : {}),
        ...(snapshot.tier !== undefined ? { tier: snapshot.tier } : {}),
        ...(snapshot.quotaState !== undefined ? { quotaState: snapshot.quotaState } : {}),
        ...(snapshot.quotaResetAt !== undefined ? { quotaResetAt: snapshot.quotaResetAt } : {}),
      });
      const nextEdge = snapshot.edgeRegion ?? null;
      if (snapshot.connected !== lastNotifiedConnected || (snapshot.connected && nextEdge !== lastNotifiedEdge)) {
        lastNotifiedConnected = snapshot.connected;
        lastNotifiedEdge = nextEdge;
        host.cloudAccount?.notifyRoutesChanged();
      }
      if (snapshot.connected && !discoveredWebAppUrl) {
        void probeRelayWebAppUrl(relayUrl, infoAbort.signal).then((webAppUrl) => {
          if (disposed || !webAppUrl) return;
          discoveredWebAppUrl = webAppUrl;
          host.remoteAccess?.setRelayStatus({ webAppUrl });
        });
      }
    },
    onPublicWebhook: async (payload) => {
      const bodyBytes = payload.bodyBase64 ? Buffer.from(payload.bodyBase64, "base64") : new Uint8Array(0);
      const headers = new Headers();
      for (const [k, v] of Object.entries(payload.headers)) {
        headers.set(k, v);
      }
      headers.set("x-ramulus-relay-delivery-id", payload.deliveryId);
      headers.set("x-ramulus-relay-received-at", String(payload.receivedAt));
      headers.set("x-ramulus-relay-delayed", payload.delayedDelivery ? "1" : "0");
      const url = `http://127.0.0.1${CompanionRoutes.companionPublicWebhookIngress(payload.publicHookId)}`;
      const req = markInternalRelayWebhookRequest(
        new Request(url, {
          method: payload.method || "POST",
          headers,
          body: bodyBytes,
        }),
      );
      const res = await fetch(req);
      const ct = res.headers.get("content-type") ?? "";
      let body: unknown;
      if (ct.includes("application/json")) {
        body = await res.json().catch(() => null);
      } else {
        const text = await res.text().catch(() => "");
        body = text ? { text } : undefined;
      }
      return { status: res.status, ...(body !== undefined ? { body } : {}) };
    },
  });
  const secondaryConnectors = relayRoutes.slice(1).map((secondaryRoute) =>
    startRelayHost({
      relayUrl: secondaryRoute.origin,
      hostId: host.hostId,
      registrationToken,
      privateKey,
      // The configured UDP endpoint belongs to the primary registration.
      // A second region has its own process identity and ICE table.
      fetch: (request, peerKey) => direct.fetch(request, peerKey),
      allowSmallUploadCredits: () => host.remoteAccess?.isFreeRelayTier?.() === false,
      publicHooks: [],
      getEntitlementsJwt: () => host.cloudAccount?.getEntitlementsJwt() ?? null,
      onStateChange: (snapshot) => {
        if (connector.connected || disposed) return;
        if (snapshot.webAppUrl && !discoveredWebAppUrl) discoveredWebAppUrl = snapshot.webAppUrl;
        host.remoteAccess?.setRelayStatus({
          state: snapshot.state === "closed" ? "error" : snapshot.state,
          connected: snapshot.connected,
          error: snapshot.error,
          hostPublicKey: route.hostPublicKey,
          ...(discoveredWebAppUrl ? { webAppUrl: discoveredWebAppUrl } : {}),
          ...(snapshot.edgeRegion !== undefined ? { edgeRegion: snapshot.edgeRegion } : {}),
          ...(snapshot.edgeRttMs !== undefined ? { edgeRttMs: snapshot.edgeRttMs } : {}),
          ...(snapshot.tier !== undefined ? { tier: snapshot.tier } : {}),
          ...(snapshot.quotaState !== undefined ? { quotaState: snapshot.quotaState } : {}),
          ...(snapshot.quotaResetAt !== undefined ? { quotaResetAt: snapshot.quotaResetAt } : {}),
        });
        if (snapshot.connected) host.cloudAccount?.notifyRoutesChanged();
      },
    }),
  );
  const allConnectors = [connector, ...secondaryConnectors];
  connector.syncPublicHooks(listHooks());
  const unsub = host.repo.subscribe((ev) => {
    if (
      ev.type === "companion.trigger.upserted" ||
      ev.type === "companion.removed" ||
      ev.type === "companion.defaults.updated"
    ) {
      connector.syncPublicHooks(listHooks());
    }
  });
  const origClose = connector.close.bind(connector);
  const wrappedConnector = {
    get connected() {
      return allConnectors.some((candidate) => candidate.connected);
    },
    get state() {
      return connector.connected
        ? connector.state
        : allConnectors.some((candidate) => candidate.state === "connecting")
          ? "connecting"
          : connector.state;
    },
    get lastError() {
      return connector.lastError ?? secondaryConnectors.find((candidate) => candidate.lastError)?.lastError ?? null;
    },
    route,
    syncPublicHooks(hooks: Parameters<typeof connector.syncPublicHooks>[0]) {
      connector.syncPublicHooks(hooks);
    },
    probeNow(timeoutMs = 3_000) {
      return Promise.all(allConnectors.map((candidate) => candidate.probeNow(timeoutMs))).then((results) =>
        results.some(Boolean),
      );
    },
    async close() {
      disposed = true;
      infoAbort.abort();
      unsub();
      await Promise.all([origClose(), ...secondaryConnectors.map((candidate) => candidate.close()), direct.close()]);
    },
  };
  if (host.setRelayRoutes) host.setRelayRoutes(relayRoutes);
  else host.setRelayRoute(route);
  return wrappedConnector;
}
