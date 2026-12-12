[简体中文](README.zh-CN.md)

# @ramulus-ai/relay

Self-host the WebSocket Relay with Node 24.22.2 or later. No hosted account or Desktop is required. The package includes the Relay server only.

```sh
npm install -g --ignore-scripts @ramulus-ai/relay@beta
```

1. Generate and securely persist two distinct random values, each at least 32 characters. Supply them through `RAMULUS_RELAY_MASTER_SECRET` and `RAMULUS_RELAY_ENROLLMENT_KEY`. Keep the master secret on the Relay. Share only the enrollment key with trusted Hosts. Alternatively use a private static route file via `RAMULUS_RELAY_ROUTES_FILE`.
2. Run `ramulus-relay` from your installed package. The default listener is `127.0.0.1:4318`. Check `/healthz` and `/v1/info`. Stop with Ctrl+C. Keep the same secrets across restarts.
3. Use a TLS reverse proxy on the same machine, redact credentials and WebSocket subprotocol headers, and forward WebSocket upgrades. Direct non-loopback listeners require `RAMULUS_RELAY_TLS_CERT` and `RAMULUS_RELAY_TLS_KEY`. Set `RAMULUS_RELAY_HOST` and `RAMULUS_RELAY_PORT` to change the bind address. For a Web shell, set `RAMULUS_RELAY_WEB_DIST` to an explicit trusted Web build directory.

See the [Relay deployment guide](https://github.com/ramulus-ai/ramulus/tree/main/apps/relay). This npm entry requires protected enrollment for dynamic provisioning even when bound to loopback.
