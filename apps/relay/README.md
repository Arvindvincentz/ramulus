# @ramulus/relay

[简体中文](README.zh-CN.md)

Self-hosted Relay between devices and Hosts. It forwards opaque Noise records over WebSockets with bounded per-device writer queues, backpressure and buffering. Host HTTP, credentials and event streams are encrypted end-to-end between the endpoints, so the Relay never sees plaintext requests, tokens, or screen streams.

It also optionally serves the built `@ramulus/web` static bundle in zero-install remote-Host mode (`https://<relay>/invite#<payload>`), letting mobile browsers scan a QR code and connect over E2EE Relay without Tailscale or a native app.

## Authentication modes

1. **Stateless auto-provisioning (recommended, zero database)**:
   - Set `RAMULUS_RELAY_MASTER_SECRET` to a random secret of at least 32 characters (e.g. `openssl rand -base64 36 | tr '+/' '-_' | tr -d '='`).
   - Optionally set `RAMULUS_RELAY_ENROLLMENT_KEY` so only Hosts with your enrollment key can register.
   - Hosts call `POST /v1/provision` signed with their Ed25519 Relay key to receive deterministic, public-key-bound `registrationToken` and `accessToken` credentials. Restarts preserve all paired Hosts and devices without any database or route file.
2. **Static route file (`RAMULUS_RELAY_ROUTES_FILE`)**:
   - Point `RAMULUS_RELAY_ROUTES_FILE` to a private JSON file mapping each persistent Host ID to distinct random 32-byte base64url `registrationToken` and `accessToken` values (plus optional pinned `hostPublicKey`).
   - Both modes may be active at the same time.

## One-command Docker deployment (with automatic HTTPS/WSS + Mobile Web/H5)

```sh
RELAY_DOMAIN=relay.yourdomain.com \
RAMULUS_RELAY_MASTER_SECRET="$(openssl rand -base64 36 | tr '+/' '-_' | tr -d '=')" \
RAMULUS_RELAY_ENROLLMENT_KEY="optional-private-key" \
docker compose -f apps/relay/docker-compose.yml up -d --build
```

Caddy terminates TLS automatically via Let's Encrypt, streams WebSockets unbuffered, and scrubs `Sec-WebSocket-Protocol` and `Authorization` from logs.

## Bare Node startup

```sh
RAMULUS_RELAY_MASTER_SECRET="$(openssl rand -base64 36 | tr '+/' '-_' | tr -d '=')" \
RAMULUS_RELAY_WEB_DIST=auto \
pnpm --filter @ramulus/relay start
```

The service defaults to `127.0.0.1:4318`. `RAMULUS_RELAY_HOST` and `RAMULUS_RELAY_PORT` select the listener; `RAMULUS_RELAY_PUBLIC_URL` overrides the advertised public invite origin (`https://relay.yourdomain.com`). For direct network TLS without a reverse proxy, supply `RAMULUS_RELAY_TLS_CERT` and `RAMULUS_RELAY_TLS_KEY`. Exclude `Sec-WebSocket-Protocol` headers from proxy logs. The endpoint accepts `wss:` for network use and permits `ws:` on loopback for local checks.

## Endpoints

- `GET /healthz`: process liveness (`200 ok`).
- `GET /v1/info`: capabilities discovery (`protocol`, `provisioning`, `enrollmentKeyRequired`, `webAppAvailable`, `webAppUrl`).
- `POST /v1/provision`: Ed25519-signed stateless Host credential issuance.
- `WS /v1/relay`: `ramulus-relay-v2` Noise-opaque multiplexed Host/device sessions (zero bridge sockets, client-initiated `ping` -> `pong` keepalive).
- `WS /v1/peer-relay`: descriptor-bound source/target opaque packet bridge. Both legs require the Host access token and a Host-signed, single-use Peer Relay descriptor. The Relay never constructs Host HTTP or decrypts application payloads.
- Optional native UDP Peer Relay: set `RAMULUS_RELAY_PEER_UDP_PORT` and optionally `RAMULUS_RELAY_PEER_UDP_HOST`. Set `RAMULUS_RELAY_PEER_UDP_ENDPOINT=udp://<public-host>:<port>` on the Host process so authenticated proof responses advertise the endpoint. It accepts only signed descriptors with `transport: "udp"`, keeps one bounded source/target flow, and leaves WSS available as the fallback.
- `GET /push/health`, `POST /push/send`: stateless redacted APNs/FCM push gateway.
- `POST /hooks/:publicHookId`: public webhook ingress bridged to connected Hosts.
- `GET /`, `/invite`, `/app`: optional zero-install Web/H5 shell when `RAMULUS_RELAY_WEB_DIST` is configured.

`pnpm --filter @ramulus/relay test` exercises real loopback sockets, stateless provisioning, Noise identity checks, static Web shell serving, binary response bodies, and event cancellation.

- Entry: `src/main.ts`
- Workspace dependencies: `@ramulus/relay-transport`

[Source organization](../../docs/en/architecture/source-organization.md) · [Layering](../../docs/en/architecture/layering.md)
