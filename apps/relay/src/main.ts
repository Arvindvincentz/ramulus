import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createPushGatewayOptionsFromEnv } from "./push-gateway.ts";
import { createRelayServer, type RelayRoute } from "./service.ts";

const file = process.env.RAMULUS_RELAY_ROUTES_FILE?.trim() || "";
const masterSecret = process.env.RAMULUS_RELAY_MASTER_SECRET?.trim() || "";
const enrollmentKey = process.env.RAMULUS_RELAY_ENROLLMENT_KEY?.trim() || null;

if (!file && !masterSecret) {
  throw new Error(
    "Configure RAMULUS_RELAY_MASTER_SECRET (>= 32 chars, stateless auto-provisioning) and/or RAMULUS_RELAY_ROUTES_FILE (static routes JSON)",
  );
}

const routes = new Map<string, RelayRoute>();
if (file) {
  const config: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error("Invalid Relay route file");
  for (const [hostId, value] of Object.entries(config)) {
    if (
      !value ||
      typeof value !== "object" ||
      typeof value.registrationToken !== "string" ||
      typeof value.accessToken !== "string" ||
      (value.hostPublicKey !== undefined && typeof value.hostPublicKey !== "string")
    ) {
      throw new Error("Invalid Relay route file");
    }
    routes.set(hostId, {
      registrationToken: value.registrationToken,
      accessToken: value.accessToken,
      ...(typeof value.hostPublicKey === "string" ? { hostPublicKey: value.hostPublicKey } : {}),
    });
  }
}

const rawWebDist = process.env.RAMULUS_RELAY_WEB_DIST?.trim() || "";
let webDist: string | null = null;
if (rawWebDist === "auto") {
  const candidate = resolve(dirname(fileURLToPath(import.meta.url)), "../../web/dist");
  if (existsSync(resolve(candidate, "index.html"))) {
    webDist = candidate;
  }
} else if (rawWebDist) {
  webDist = resolve(rawWebDist);
}

const publicWebAppUrl = process.env.RAMULUS_RELAY_PUBLIC_URL?.trim() || null;
const certificate = process.env.RAMULUS_RELAY_TLS_CERT;
const key = process.env.RAMULUS_RELAY_TLS_KEY;
if (Boolean(certificate) !== Boolean(key)) throw new Error("Set both Relay server TLS files");
const tls = certificate && key ? { cert: readFileSync(certificate), key: readFileSync(key) } : undefined;
const host = process.env.RAMULUS_RELAY_HOST ?? "127.0.0.1";
const port = Number(process.env.RAMULUS_RELAY_PORT ?? 4318);
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Invalid Relay port");
const peerRelayUdpPortRaw = process.env.RAMULUS_RELAY_PEER_UDP_PORT?.trim();
const peerRelayUdpPort = !peerRelayUdpPortRaw ? null : Number(peerRelayUdpPortRaw);
if (
  peerRelayUdpPort !== null &&
  (!Number.isInteger(peerRelayUdpPort) || peerRelayUdpPort < 0 || peerRelayUdpPort > 65535)
) {
  throw new Error("Invalid Peer Relay UDP port");
}
const peerRelayUdpHost = process.env.RAMULUS_RELAY_PEER_UDP_HOST?.trim() || host;
const pushGateway = createPushGatewayOptionsFromEnv(process.env);

const relay = createRelayServer({
  routes,
  ...(masterSecret ? { provisioning: { masterSecret, enrollmentKey } } : {}),
  ...(webDist ? { webDist } : {}),
  ...(publicWebAppUrl ? { publicWebAppUrl } : {}),
  pushGateway,
  ...(tls ? { tls } : {}),
  ...(peerRelayUdpPort === null
    ? {}
    : {
        peerRelayUdp: {
          host: peerRelayUdpHost,
          port: peerRelayUdpPort,
          webRtc: process.env.RAMULUS_RELAY_PEER_WEBRTC === "1",
        },
      }),
});

relay.peerRelayUdp?.once("listening", () => console.log("Peer Relay UDP listening", relay.peerRelayUdp?.address()));
relay.peerRelayUdp?.on("error", (error) => console.warn("Peer Relay UDP unavailable", error.message));
relay.server.listen(port, host, () => {
  const address = relay.server.address();
  const features = [
    routes.size > 0 ? `static-routes:${routes.size}` : null,
    masterSecret ? `auto-provision${enrollmentKey ? "(key-protected)" : "(open)"}` : null,
    webDist ? "web-shell" : null,
  ]
    .filter(Boolean)
    .join(", ");
  console.log(`Ramulus Relay listening`, address, features ? `[${features}]` : "");
});

const shutdown = () => {
  void relay.close().catch(() => {
    process.exitCode = 1;
  });
};
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
