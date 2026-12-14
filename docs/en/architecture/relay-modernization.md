# Ramulus Relay and Viewer streaming modernization

[简体中文](../../zh-CN/architecture/relay-modernization.md) · [Documentation](../index.md) · [Client architecture](clients.md) · [Viewer streaming redesign](viewer-streaming.md)

**Fix adaptation and mixed-traffic queues first. Test a separate media path for continuous video.** Keep Cloudflare WSS on port 443 for pairing, signaling, routine requests, and recovery. Make the first verified path usable immediately. With consent, look for a faster direct path in the background. Users need neither Tailscale nor a protocol picker. This review is dated 2026-12-12. The proposed changes and pilot thresholds have yet to ship.

## Working tree results

The deployment observations and controlled comparisons below document the starting point. [Viewer implementation status](viewer-streaming.md) covers consent and switching.

| Change | Evidence and remaining limits |
| --- | --- |
| Direct route recovery | A remembered Relay starts alongside eligible direct routes and retains a 120 ms grace period for direct proofs. In automatic mode, after the first successful direct recheck, the foreground SDK schedules a second signed proof for that address. Isolated loopback tests with a simulated LAN outage switched from Relay to LAN in 1.55 s and 1.54 s on separate runs around a Relay restart. Both paths rejected the revoked grant. These timings start at the recovery check and exclude outage detection and public ICE. |
| Manual switching | Two isolated loopback runs, one before and one after restarting the local Relay, each switched Relay → LAN → Relay → LAN. Each run fetched one initial snapshot and opened four event streams at the same cursor. All six changes used one new proof each and took 15–49 ms from selection to new SSE headers. The SDK stayed live through a simulated unreachable target and a failed preference save. These are control-path measurements. They exclude WAN latency and video startup. |
| Mux scheduling before encryption | In a simulated 8 Mbps transfer with a concurrent 4 MiB download, small-request P95 fell from 462 ms to 191–312 ms across local runs. Download time changed from 4.294 s to 4.289–4.563 s. These runs measure contention. They do not establish WAN video delay. |
| Single-viewer adaptation | Stable high RTT alone no longer lowers quality. Fresh probe sequences distinguish queue growth from distance. Decode pressure limits frame rate first. Correlated delay with backlog or loss can reduce bitrate. Healthy media samples allow recovery. HTTP quality follows the selected preset and shared viewers restore capture limits. |
| Browser over Relay | Eligible paired CDP sessions on unmetered Relay receive bounded JPEG updates. Metered or unsupported sessions use single-flight screenshots. Hiding the view cancels work. |
| Verification | On a local two-Host harness, forced Relay pairing and reading Computer settings succeeded. Missing consent returned HTTP 403. The same device got HTTP 401 after revocation. This excludes public ICE, Cloudflare deployment, physical capture and customer charges. |

## Trace symptoms to the right path

| Symptom | Check first | Priority |
| --- | --- | --- |
| Quick acknowledgment, seconds between screen changes | Computer `relayLite` or Browser `http_fallback` and metering | Distinguish preview from continuous video. A shorter RTT cannot remove a two-second send interval. |
| Initially sharp, then blurry and jerky within seconds | Target bitrate, baseline RTT, and last downgrade reason for a single WS or WebRTC viewer | Fix the fixed RTT trigger and check source resolution and receiver load. |
| Opening a file slows even the terminal | Relay send queue age, credit stalls, and Host echo | Bound bulk bursts before comparing regions. |
| Responsive pointer, delayed effects of clicks or typing | Separate local prediction, Host receipt, and first corresponding frame | Measure input and video backlog independently of the predicted cursor. |
| Motion looks acceptable but small text stays blurry | Encoded dimensions, physical canvas pixels, zoom, and delivery of a sharp refresh | Restore text detail at rest while keeping motion responsive. |

## Current deployment and measurements

| Evidence | Observation | What it establishes |
| --- | --- | --- |
| Public endpoints, 2026-12-12 03:43 SGT | Six consecutive requests to `relay.ramulus.app/healthz` returned 200 over HTTP/2. TTFB on the new connection was 804 ms. Five requests on the reused connection took 196–269 ms, with a median of 217 ms. All entered through `LAX`. | The cost of reaching the Worker from this device on one network. The health check bypasses the Host and its Durable Object. |
| Public `/v1/info` | Returned `ramulus-relay-v2`, product tier `free`, Web invitation URL `https://ramulus.app/invite`, and ingress region `LAX`. | Product tier and Cloudflare account plan are independent settings. The ingress region cannot locate the object serving a Host session. |
| Application baseline | `5340737` and working-tree changes include the HTTP stream marker, warm background connections until idle, and removal of the second SSE batch. | Compare releases and run regressions before attributing symptoms to the earlier 85 ms wait, 32 second disconnect, or 45 second idle timeout. |

The ingress Worker verifies the access token before routing by Host registration identity to a single `HostSessionDO`. The Host opens one outbound WebSocket. Each device opens its own session, and the relay forwards opaque Noise records. The DO owns session IDs, sockets, and fair-use quotas. The Host owns pairing, authorization, and application state. [Relay transport](../../../packages/relay-transport/README.md) · [Self-hosted Relay](../../../apps/relay/README.md)

Operators retain version, binding, and usage snapshots separately. Compare Worker requests, namespace metrics, and actual billing independently. [Wrangler commands](https://developers.cloudflare.com/workers/wrangler/commands/workers/) · [DO metrics](https://developers.cloudflare.com/durable-objects/observability/metrics-and-analytics/)

## Viewer and Relay before the changes

See the [Viewer streaming redesign](viewer-streaming.md) for capture, encoding, subscriptions, input, and product decisions. This section documents current behavior, baselines, and path comparisons.

Record the Host route, media and input transports, effective entitlement, and fallback reason together. `relayOnly` selects HTTP before transport preferences apply. Selecting WebRTC alone cannot upgrade an official Relay session today. Direct failures can also fall back to HTTP, so `relay_abr` alone cannot identify Cloudflare. [SDK negotiation](../../../packages/client/src/computer-client.ts) · [Host tier selection](../../../apps/host/src/computer/http.ts) · [Media broker](../../../apps/host/src/computer/media-broker.ts)

| Current path | Media and input | Consequence |
| --- | --- | --- |
| Computer `local_ws` | Verified direct endpoint including LAN or an existing private network. Binary WS, WebCodecs, cumulative receive acknowledgments, and control on the same connection. | Supports high refresh rates. Interactive zoom above 1× can request a sharp region after about 240 ms of debounce on this path. |
| Computer `webrtc` | Host APIs exchange SDP and ICE. A video element plays H.264 RTP. Reliable control and unordered telemetry use separate channels. | Measure jitter buffering, loss, and decode separately. TWCC negotiation and PLI handling alone cannot establish encoder feedback. A video track does not convey lossless image patches automatically. |
| Computer regular `relay_abr` | Downstream `stream-http` and upstream `control` POST. A 128 KiB queue drives single-viewer backpressure and allows an oversized keyframe through a nearly empty queue. | The default experiment started at 60 FPS and 20 Mbps. A downgrade multiplies a target of at most 4 Mbps by 0.65 and subtracts 5 FPS. Recovery adds 5 FPS and multiplies by 1.25 every 5 seconds up to the ceiling. Quality can remain below its starting level. |
| Computer Lite | Enabled on the Relay surface with an effective free entitlement. A lone viewer starts at 1 FPS and 250 kbps. Forward at most one independent image every 2 seconds, skip deltas and region patches, mute audio, and space poses at least 600 ms apart. | 0.5 FPS is a ceiling. A delta at the deadline still requires a new keyframe. Keepalive is about 60 seconds and the SDK skips active stream probes. Label this as a low-rate preview. |
| Browser Viewer | Direct routes can use WS. Relay fetches JPEG over HTTP, quality 52 every 2.5 seconds when metered or every 750 ms when unmetered, plus action-triggered refreshes. | The callback hardcodes `1440×900`. Check image, viewport, and input coordinates first. Computer encoder tuning cannot affect this path. |

[Browser transport](../../../packages/client/src/browser-client.ts) · [Viewer input and telemetry](../../../packages/workbench-ui/src/computer/ComputerStageView.tsx) · [Decode and presentation](../../../packages/workbench-ui/src/computer/ComputerCanvas.tsx) · [Computer architecture](computer-control.md)

## Two reproducible baseline experiments

### Stable high RTT can drive repeated downgrades

Reuse the [MediaBroker fixture](../../../apps/host/src/computer/media-broker.test.ts) with simulated IPC, isolated SQLite, and a controlled clock. A single loopback WS sends 14 `stream.telemetry` samples at one-second intervals. Hold decode at 4 ms, render at 60 FPS, and drops at zero. Vary only reported RTT. Values are requested `stream.reconfigure` limits in FPS / Mbps.

| RTT | Start | Sample 1 | Sample 6 | Sample 13 |
| --- | --- | --- | --- | --- |
| 80 ms | 60 / 20 | Unchanged | Unchanged | Unchanged |
| 220 ms | 60 / 20 | 50 / 14.4 | 5 / 2.786 | 5 / 0.300 |

Single-viewer WS and WebRTC share a controller. Any RTT over 180 ms, decode over 28 ms, buffer of at least 6 frames, or at least 3 drops can trigger a 10 FPS reduction and a 0.72 bitrate multiplier after a 500 ms cooldown. The SDK probes every 3 seconds while Viewer can report once a second, so a single RTT sample can recur. HTTP skips this telemetry. The experiment exercised controller decisions without actual capture, encoding, or public WebRTC.

### Bulk transfers delay small requests

Use actual [RelayMux](../../../packages/relay-transport/src/mux.ts), Noise, and [SocketStream](../../../packages/relay-transport/src/channel.ts) over ordered simulated links at 8 Mbps each way, 40 ms propagation each way, and zero loss. After warmup, start 40 small GETs with two-byte replies at 100 ms intervals, optionally alongside a 4 MiB download. Each range spans the individual percentiles from three independent runs.

| Socket write limit | Download | Small GET P50 | Small GET P95 | Download time |
| --- | --- | --- | --- | --- |
| 512 KiB | Off | 83–86 ms | 86–95 ms | — |
| 512 KiB | On | 384–389 ms | 465–471 ms | 4.295–4.305 s |
| 128 KiB | On | 164–178 ms | 193–250 ms | 4.288–4.516 s |

At 8 Mbps, 58 KiB takes about 59 ms to serialize and 384 KiB takes about 393 ms. This isolates queueing without TCP loss, Cloudflare, or native video. The 128 KiB case tests sensitivity. Long high-bandwidth paths need enough in-flight data. Bound time waiting to send before tuning windows.

## Improve interaction and image quality first

1. **Make stalls attributable.** Surface capture, encode submission, completion, and elapsed time from `stream.stats.pipeline`. Add per-viewer send wait, receipt, decode, presentation, and discard reasons. `stream.frame_ack` acknowledges receipt. For WebCodecs track `decodeQueueSize`, decode-to-draw time, and superseded frames. For RTC measure `ΔjitterBufferDelay / ΔjitterBufferEmittedCount`, loss, and decode from counter deltas. Treat a zero denominator as missing. Observe compositor submissions with `requestVideoFrameCallback`. Record dimensions, codec, hardware acceleration when known, requested and actual bitrate, and reasons for every change. [WebRTC stats](https://www.w3.org/TR/webrtc-stats/) · [WebCodecs](https://www.w3.org/TR/webcodecs/) · [Video callbacks](https://developer.mozilla.org/en-US/docs/Web/API/HTMLVideoElement/requestVideoFrameCallback)
2. **Separate distance, congestion, and decode pressure.** Trial a low percentile of each path's last 30 seconds of RTT as baseline. Deduplicate probe IDs and reset on network changes. Reduce bitrate when queueing grows alongside loss or insufficient throughput for two fresh windows. Act immediately on a full queue. Limit FPS or pixels for receiver backlog. Use isolated high RTT only for selection. After 5 healthy seconds recover gradually within preset, display, and throughput limits. Start HTTP from effective settings and distinguish product caps from temporary limits. Establish one RTC bitrate controller and verify its sender feedback loop.
3. **Keep motion fresh and restore text at rest.** Current caps are `2880×1800` for Auto and Smooth, `3840×2400` for Sharp, and `1280×800` for Saver. At `2880×1800@60`, 4 Mbps allows about 0.013 bits per pixel per frame, a budgeting heuristic. Fit visible area, device pixel ratio, source dimensions, and preset without repeated scaling. Favor cadence for scrolling and resolution for typing. Compare against the current 650 ms static refresh and prioritize visible regions. Discard stale patches by generation, `geometryEpoch`, and base frame sequence. Test an authorized static image channel for RTC. On Lite replace only the next budgeted preview. [Capture presets](../../../apps/host/src/computer/coordinator.ts)
4. **Recover per viewer.** With shared capture, keep the freshest decodable image for a slow subscriber. After a prediction gap wait for a new IDR and coalesce keyframe requests. Never attach arbitrary deltas to an old frame. Test fast plus slow viewers, Lite plus full-rate, hide, and resume before considering independent preview sampling. A second encode requires CPU, GPU, and power headroom.
5. **Reduce input queueing.** HTTP allows one outstanding input. Ordered WS and RTC allow up to 12 discrete inputs and coalesce movement and wheel events. At 220 ms RTT five serialized actions spend about 1.1 seconds waiting for acknowledgment alone. Test ordered control or short sequenced batches, validate lease and geometry, and return per-action results. Preserve click, press, and release order. On disconnect honor the Host's unknown outcome and lease revocation rules without blind replay.
6. **Treat Browser separately.** Return actual dimensions and image sequence, prioritize post-action updates, and pause when hidden. Test binary delivery triggered by visual changes, at most one pending image per viewer, a sharp static refresh, and bounded polling fallback. Use bytes, action-to-visible delay, and legibility to decide whether video encoding is worthwhile.

## Optimize the primary Cloudflare path

1. **Measure the Worker, the Host, and the queues independently.** Record time to the first usable event, Relay heartbeat RTT, Host echo RTT on the same verified connection, mux queue and socket drain waits, and disconnect reasons. Aggregate by ingress region, path, and release version. Keep the public health check lightweight and use paired test devices for end-to-end probes. Batch session counters and limit logs to diagnostic fields that exclude raw tokens, application payloads, and candidate addresses. [Cloudflare DO metrics](https://developers.cloudflare.com/durable-objects/observability/metrics-and-analytics/)
2. **Schedule by stream.** Each stream has a 512 KiB window and a 128 KiB credit threshold. All share a serialized writer. Before encryption prioritize flow control, input receipts, terminals, and first events, then rotate video and files fairly by bytes. Preserve in-stream order, minimum file share, and per-device limits. Trial 16–32 KiB bulk bursts and compare queue age, throughput, and quota use. Noise records already sent cannot be preempted and the cloud cannot classify encrypted streams. [Host SSE](../../../apps/host/src/server.ts) sends the first batch after idle immediately and defaults to a 50 ms Relay window. Keep producer batching and measure first text, terminal echo, and message counts. [Client network profiles](../../../packages/client/src/local-cache.ts) are conservative when RTT is unknown and consider measured RTT, data saving, and network state independently of video entitlement. [SDK recovery and caching](../../../packages/client/README.md)
3. **Keep hibernation and warm connections.** Retain DO WebSocket Hibernation auto-response and the client's usual idle timeout. Compare DO wakeups, CPU, SQL reads and writes, and connection starts before and after the existing local changes ship. Verify attachment reconstruction after hibernation, replacement of the authenticated Host socket, session-ID uniqueness, and midnight quota rollover. Measure count loss when a process exits or sparse traffic repeatedly hibernates. Adjust quota write batches once the drift is bounded. [Cloudflare WebSocket Hibernation](https://developers.cloudflare.com/durable-objects/best-practices/websockets/) · [DO lifecycle](https://developers.cloudflare.com/durable-objects/concepts/durable-object-lifecycle/)
4. **Compare placements using new Cloudflare objects.** Use representative Host and device networks to compare default placement and `apac` in an isolated environment. Record both network exits and full-path P50 and P95, including Hosts that use a proxy. Pilot with new Hosts first. For users concentrated in Northeast or Southeast Asia add separate new objects with `apac-ne` or `apac-se` respectively. A placement hint is best effort and applies when the object is first created. Existing objects require a migration design with one owner for each registration, a way to drain old sockets, and quota handoff. Keep production routing keyed by Host registration so each browser's ingress PoP shares the same owner. [Cloudflare object placement](https://developers.cloudflare.com/durable-objects/reference/data-location/#provide-a-location-hint)

## Regional relays and automatic path selection

Tailscale publishes the recipient's home DERP. The sender can dial that region on demand and the recipient can reuse the connection for replies. The home relay supports discovery and fallback, while same-region redundancy can use one forwarding hop. When the old path still works, a material improvement avoids churn. These ideas fit Ramulus's Host-to-device topology. [DERP architecture](https://github.com/tailscale/tailscale/blob/v1.104.7/derp/README.md) · [Reverse-path reuse](https://github.com/tailscale/tailscale/blob/v1.104.7/wgengine/magicsock/derp.go#L315-L370) · [Region switching](https://github.com/tailscale/tailscale/blob/v1.104.7/net/netcheck/netcheck.go#L1289-L1419)

| Stage | Initial pilot |
| --- | --- |
| Host registration | Run the existing `apps/relay` in one region that wins in measurement. Test Hosts keep both regional and official outbound connections under the same Host identity and paired-device authorization. Restrict the regional endpoint to approved Hosts and devices with relay-specific credentials. |
| Discovery and verification | Obtain a route descriptor binding the endpoint and expiry to the Host key from a verified Host or pairing material. Cache the last verified descriptor so paired devices can try an available endpoint during a directory outage. Independently verify each path with Noise or the existing direct Host identity check, and apply Host authorization. |
| Selection | Start on a verified warm path. On a cold start, let available candidates compete to deliver the first usable response. Compare round trips to the same Host, loss or failure rates, and queue latency in the background. Promote a path after consecutive qualifying samples and use a jittered cooldown for failed candidates. |
| Recovery | Prefer the warm alternate on failure and resume SSE from the last applied durable cursor. If a request fails near commit, use the original Host, authority, payload, and command ID to recover its receipt. Each request is submitted on one path, and switching keeps the original command ID. |
| Rollout boundary | Withdraw the regional candidate if pressure or outages exceed the pilot budget and let official Relay take over. Keep the quota boundary on official sessions, with separate concurrency and bandwidth limits for the pilot. Decide unified metering and regional operations before commercial rollout. |

### Select application and media paths independently

Borrow [Tailscale's connection upgrades](https://tailscale.com/docs/reference/connection-types) and fallback after initial reachability. Peer Relay needs an authorized node with a UDP port reachable from both ends. NetBird offers QUIC/UDP 443 and WSS/TCP 443. Compare existing regional WSS for application traffic and reuse WebRTC for the first media pilot. Defer the operational cost of a native UDP relay, device-wide VPN, or multi-party SFU until demand warrants it. [Peer Relay](https://tailscale.com/docs/features/peer-relay) · [NetBird](https://docs.netbird.io/selfhosted/maintenance/scaling/set-up-external-relays)

| Policy | Application and signaling | Media |
| --- | --- | --- |
| Default | Verified existing direct route or official WSS | Direct WS or HTTP with explicit free-tier preview labeling. Keep new public probes disabled. |
| Media relay pilot | Keep the original connection and issue authorized short-lived credentials | Allow only TURN relay candidates. Both ends disallow direct candidates. Require separate pilot permission and retain the original path on failure. |
| Both endpoints allow punching | Exchange short-lived negotiation data on the authenticated connection | Try direct ICE in the background. Assess quality after the first decodable frame. Retain authorized relays on restricted networks. |
| Later direct application transport | Reuse SDK route management and independently verify Host identity, authorization, and Noise on the new carrier | Validate Mux over a reliable ordered DataChannel, message limits, flow control, and reconnection. Media success alone never moves application traffic. |

**Implementation boundaries.** Have [SDK routing](../../../packages/client/src/remote-host.ts) supply the verified connection. Replace the Computer client’s `relayOnly` early return with immediate HTTP followed by authorized negotiation. The Host checks session visibility, device authorization, and policy generation on offers, subsequent candidates, and media admission. Allow one input channel during transitions. Workbench shows both the application route and media mode, such as “Official relay · Low-rate preview” or “Official relay · Direct video”.

**Trial switching rules.** On a healthy path require three valid windows, at least 20% and 20 ms improvement in median Host echo, no tail regression, and 30 seconds of cooldown after switching. Assess visible delay, freezing, and text separately for media. Obtain a keyframe and verify dimensions before changing paths. Briefly keep the old path read-only, switch input ownership atomically, and discard callbacks from the previous generation. Exit immediately on hard failure or revocation and revalidate the lease before input. Registering a second Host with the same identity on the official DO replaces the first. Give regional alternatives independent endpoints and credentials with signed expiry. Avoid duplicate registration on one DO.

**Cloudflare Realtime TURN & Rust `IceDriver`.** Keep WSS signaling. Bind the SDP fingerprint, device, nonce, and expiry to the authorized Host session. Keep long-lived keys on the backend, issue limited short-lived credentials per device, and remove bundled STUN entries. Require `iceTransportPolicy: "relay"` on the client and `IcePolicy::ManagedTurnRelayOnly` in Rust `ramulus-media-rtc` (`str0m` + `IceDriver`, replacing legacy `werift`), supporting both UDP 3478/443 and TLS 5349/443 (`rustls` + `rustls-native-certs`). Verify the selected pair, zero host/srflx candidate leaks, revocation, and reconnection after expiry. Realtime excludes the Cloudflare China Network, so measure actual exits separately. [TURN](https://www.rfc-editor.org/rfc/rfc8656.html) · [Ports](https://developers.cloudflare.com/realtime/turn/) · [Credentials](https://developers.cloudflare.com/realtime/turn/generate-credentials/) · [Coverage and billing](https://developers.cloudflare.com/realtime/turn/faq/)

## User consent for hole punching

- Offer a default-off **Allow direct connections through NAT traversal** setting on Host and device, explaining possible disclosure of the public address to the peer. Exchange direct candidates only after pairing and mutual consent. On disable or revocation, stop probing, discard candidates, close the punched path, and return to an allowed route. Keep existing manual addresses and private access independent. The TURN trial needs separate permission and never activates merely because punching is off.
- Native Rust `IceDriver` privacy enforcement (`ramulus-media-rtc/src/stun_turn.rs`): replaces legacy `werift` so `IcePolicy::LanOnly` enumerates private LAN/Tailscale interfaces only with zero public STUN probes, `IcePolicy::PublicDirect` queries STUN only after mutual consent, and `IcePolicy::ManagedTurnRelayOnly` emits exclusively TURN relay candidates (verified with 0 host/srflx candidate leaks). On Host-side Relay multiplexing, `ramulus-relay-core` (`RAMULUS_RUST_RELAY_MUX=1`) runs Noise XX + 9-byte `RelayMux` with 4-tier pre-encryption priority scheduling (24 KiB bulk slicing) while keeping Cloudflare DO Hibernation keepalives and Node.js Hono authorization authority intact. [WebRTC policy](https://www.w3.org/TR/webrtc/)
- The SDK manages relay and direct carriers under the existing remote Host route and keeps one relay warm. After endpoint authentication and sufficient path quality, let the direct carrier serve new requests. Drain existing streams or use their recovery semantics. SSE uses a cursor, commands use original receipts, and terminals use existing session recovery support. Show whether the current path is direct, regional relay, or official Relay. [SDK route lifecycle](../../../packages/client/src/remote-host.ts)
- Verify residential NAT, cellular, double NAT, IPv6, UDP-blocking offices, and network changes. For eligible consenting sessions measure success, share of time direct, fallback time, and billable units saved.

## Cost and capacity

Compare both Cloudflare account totals and Relay namespace metrics by UTC day. Collect at least seven consecutive days of Worker requests, metered DO requests, active GB-s, SQL reads and writes, WebSocket opens, and relayed bytes alongside active device counts and usage hours. Worker and DO analytics use different units from billing. Cloudflare counts incoming WebSocket messages at 20:1 for billed DO compute requests, with connection opens and other calls accounted for separately. Auto-response does not incur additional billable duration. On Workers Free, published limits are 100,000 DO requests, 13,000 GB-s, and 100,000 SQLite rows written per day. The product default of 15,000 frames is a per-Host fair-use quota. That volume of data frames alone corresponds to roughly 750 DO compute requests before control messages, connection opens, storage, and active duration. [Cloudflare pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) · [WebSocket metrics](https://developers.cloudflare.com/durable-objects/observability/metrics-and-analytics/#websocket-metrics)

**Separate video frames, product quotas, and billed requests.** Relay usage counts binary messages in both directions. Exhaustion rejects admission and can disconnect devices. With exactly one message per image, no other traffic, and complete accounting, 15,000 messages last 500 seconds at 30 FPS, 250 seconds at 60 FPS, or 8 hours 20 minutes at 0.5 FPS. Fragmentation, reverse credits, input, and other work shorten these times. Reserve capacity for chat, approvals, and control before Host encryption. Stop continuous media near the limit. Keep the total cap on the DO. Measure batch accounting drift across hibernation, crashes, and retries.

**Budget TURN separately.** Under [Realtime pricing](https://developers.cloudflare.com/realtime/sfu/platform/pricing/), TURN and SFU share the first 1,000 GB each month, then cost USD 0.05 per outbound GB. At 4 Mbps, one billable direction consumes about 1.8 GB per hour or USD 0.09 per marginal hour above the allowance before overhead, retransmissions, and other directions. Use actual billed egress per useful viewing hour and cap concurrency, duration, and monthly spend. Fewer DO messages can still leave a higher total bill.

| Decision | Evidence |
| --- | --- |
| Improve the existing Cloudflare path | Identify the saturated metric at peak. Reduce reconnects or redundant probes if opens dominate, examine small-message batching and media if incoming frames dominate, and isolate session allocation and quota writes if storage activity dominates. Start with 70% and 85% observation thresholds and calibrate against real usage. |
| Add a regional node | Look for sustained improvement in first event, interactive P95, and recovery for the same devices. Include fixed node costs, bandwidth, health probes, and dual connections. Compare cost per active device-hour. |
| Expand the direct pilot | Track successful attempts, direct path duration, application bytes bypassing the relay, and DO frames. Measure savings using bytes and billing changes. A successful negotiation establishes that the path worked at that moment. |

## Verification, rollout, and rollback

### Experiment order and stop conditions

| Phase | Isolate | Initial gates |
| --- | --- | --- |
| 0 Observability and privacy | Default off, denial, revocation, renegotiation | Zero public probes by default and zero peer punching without mutual consent. Stop on candidate leaks or unauthorized access. |
| 1 Controller and queues | Fixed 80/220 ms, separate slow decode, bandwidth drop, and concurrent 4 MiB download groups | No repeated downgrade on healthy high RTT. Recover after congestion. Improve mixed interactive P95 by at least 20% with at most 10% throughput regression. |
| 2 Viewer | Same preset and content, independently vary adaptation, static refresh, and Browser updates | Reduce motion freeze time share by at least 30% relatively and P95 time to sharp text after settling by at least 20%. Preserve small-text recognition. Keep zero baselines at zero. |
| 3 Paths | Existing WSS, regional WSS, TURN, and consented direct | Compare input-to-visible P95, usable time, and cost per viewing hour at equal quality and workload. Report Lite upgrades to continuous video separately with incremental cost. |
| 4 Rollout | Small test Host cohorts with independent switches | Withdraw the affected capability and restore a verified path on duplicate actions, stuck keys, stale frames across generations, permission failure, or budget breach. |

**Repeatable workloads.** Interleave at least five runs per group with the same screen, scale, encoder, and preset. Cover static code and small Latin and Chinese text, scrolling, dragging, key echo, zoom, resize, two viewers, and resume. Include at least 60 seconds of motion and a separate 90-second idle and recovery test. Cover RTT of 20/80/220 ms, 2/8/25 Mbps, 0/1/3% loss, and burst jitter. Vary one factor before combinations. Segment by desktop, tablet, phone, and hardware decode. Retain counts and percentiles.

**Timing.** On one client monotonic clock measure dispatch to Host acknowledgment and dispatch to the first presented frame with the corresponding test marker. Record input queue time separately. Change the visible marker by input sequence and exclude predicted cursors. Avoid subtracting unsynchronized clocks. Spot-check glass-to-glass with high-speed video. In continuous motion flag a freeze at the greater of three times the average interval over the previous 30 frames and that average plus 150 ms. Separate idle, hidden, and Lite preview age. Align fixed text crops at equal scale for recognition, edges, and SSIM. Inspect colored small text manually. Retain only synthetic test images. [Freeze definition](https://www.w3.org/TR/webrtc-stats/#dom-rtcinboundrtpstreamstats-freezecount)

### Release safeguards

1. **Baseline and isolated acceptance.** Keep the Host, device, and workload fixed and record release version, ingress PoP, network type, and sample count. Use the project's isolated multi-Host Relay environment for pairing, connection recovery, and revocation. Include two real network exits, cross-region access, UDP blocking, Wi-Fi to cellular changes, background resume, and relay restart in the network pilot.
2. **Pilot gates.** Limit first-usable P95 regression to 5% with punching disabled. Target a P95 of at most 1 second from disconnection to resumed events with a verified warm standby. Time the first usable frame separately. Require zero duplicate commands and zero unauthorized access. Review all proposed performance gates after baseline collection.
3. **Cloudflare rollout order.** Verify end to end on an isolated Worker and namespace, then expand to a small cohort of test Hosts. Record active versions, bindings, and rollback versions. Verify protocol and storage compatibility across Worker and DO versions. Observe reconnects, errors, interrupted streams, and usage as the rollout expands. Give regional candidates and the hole-punching pilot independent controls so an operator can withdraw a candidate or stop probing before rolling back the Worker if needed. Cloudflare version rollback does not restore application DO storage. [DO code updates](https://developers.cloudflare.com/durable-objects/deployments/durable-objects-code-updates/) · [Worker versions and rollback](https://developers.cloudflare.com/workers/versions-and-deployments/)

## Open questions

- Choose the initial regional pilot location using observed Host and device distribution and round-trip times. Confirm the Cloudflare account plan, current usage, and regional node budget before provisioning the test.
- Decide free preview and continuous video entitlements, TURN spending limits, and coverage objectives. Evaluate object migration, dedicated regional nodes, and a second encode independently from pilot evidence.
