# @ramulus/relay-transport

[简体中文](README.zh-CN.md)

`createDirectFetch` runs a separate Noise XX handshake over an ordered, reliable binary WebRTC data channel with the Relay adapter’s device key and pinned Host key. `SocketStream` splits encrypted output into 16 KiB messages for that channel and retains bounded queues and flow control. The original WebSocket remains available for fallback. The Client SDK manages discovery, verification and handoff.

`prepareRelayFetch` completes the shared Noise handshake without opening a Host request. A caller can check the remaining routes before deciding which read to send.

For a short suspension, `suspendRelayFetch` retains only an idle authenticated channel and stops keepalives. The next use checks expiry even if timers were frozen. `closeRelayFetch` also cancels a handshake in progress. `getRelayResponseTime` measures from submission to the authenticated mux through Host response headers, including queueing and processing.

End-to-end HTTP and event-stream transport between a paired device and its Host.

Before Noise encryption, `RelayMux` keeps FIFO order per stream and rotates streams after each record. Up to eight records of 4 KiB or less can pass waiting bulk traffic before its next turn. Adjacent scheduled records are coalesced into bounded 16 KiB Noise writes, following DERP's small buffered-writer pattern while preserving control-frame preemption. The 58 KiB payload ceiling stays fixed. Each stream starts with a 512 KiB credit window and grows toward its bounded receive-buffer limit after a full window drains, while slow consumers remain isolated. Socket backpressure starts with a 128 KiB window, grows on fast drains up to the configured limit, and returns to short bursts on slow drains. Cancelling a request cannot release shared backpressure.

`RelayMux.getStats()` reports the largest active adaptive credit window for client and Host streams plus coalesced write counts, so queue and RTT experiments can distinguish flow-control growth, socket backpressure and small-write batching. Peer Relay packet legs reject writes above their bounded channel buffer and tear down the paired bridge instead of accumulating unbounded opaque packets. `PeerRelayDatagramChannel` shares the signed hello, ready acknowledgment, ordered sequence checks and bounded send policy for native UDP or WebTransport adapters.

`createRelayFetch` takes a Relay endpoint, the Host ID and the Host's pinned Ed25519 public key. It uses the device's key when supplied and otherwise generates a key for the fetch adapter's lifetime. Using `ramulus-relay-v2`, it opens one persistent Device WebSocket authenticated through libp2p Noise XX and multiplexes concurrent HTTP requests and long-lived SSE streams (`RelayMux`) over that single encrypted session, with single-frame inline packing for small payloads (<= 54 KiB), client-initiated `"ping"` -> `"pong"` keepalives (zero-wake under Cloudflare Durable Objects WebSocket Hibernation), and passive edge RTT telemetry (`getRelayFetchTelemetry`). Cancellation resets only its stream without interrupting sibling streams.

`startRelayHost` maintains one persistent outbound Host WebSocket (`role=host`, zero `role=bridge` sockets) and demultiplexes connected devices by 4-byte `sid` prefixes (`MuxedHostSessionStream`). Each device has its own Noise XX session. The transport forwards response chunks as the producer writes them. The injected handler receives a Fetch API request and the authenticated Noise device public key, applying the same Host permissions as direct routes. When the last request completes or is cancelled, the Device WebSocket remains reusable for up to 10 minutes of inactivity by default. On interruption the Client uses the original command and event recovery workflow.

`generateRelayKey` returns unpadded base64url Ed25519 keys. Store private keys in the owning platform's credential storage. The private form contains 64 raw bytes and the public form contains 32. `relayPublicKey` derives the pin from a stored private key. `signRelayProvisionRequest` and `verifyRelayProvisionRequest` sign and verify Ed25519-authenticated stateless Host provisioning requests (`POST /v1/provision`). `unwrapEd25519Spki`, `wrapEd25519Spki`, `verifyEd25519Spki`, and `generateAndSignEd25519Spki` provide pure-JS RFC 8410 SPKI verification and ephemeral device-proof signing fallbacks for Android/older WebViews or non-secure LAN contexts where `crypto.subtle` lacks Ed25519 support. Relay registration and access tokens are separate from the keys and Host-issued credentials.

- Entry: `src/index.ts`
- Workspace dependencies: none

[Source organization](../../docs/en/architecture/source-organization.md) · [Layering](../../docs/en/architecture/layering.md)
