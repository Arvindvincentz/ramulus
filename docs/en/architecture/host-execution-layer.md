# Host execution layer and process continuity

[简体中文](../../zh-CN/architecture/host-execution-layer.md) · [Documentation](../index.md) · [Host continuity](host-continuity.md) · [Clients](clients.md)

**Status · Phase 0, Phase 1, Phase 2, and operational hardening implemented; Phase 3A (macOS signed Helper) planned.** Ramulus keeps its thin Electron Desktop, independent always-on Host, and single `@ramulus/client` contract ([Architecture](../../../ARCHITECTURE.md)). This document defines the thin, OS-aware execution boundary beneath `apps/host` so local and remote Hosts survive restarts, upgrades, and concurrent handoffs cleanly across macOS, Linux, Windows, and Portable Linux environments.

## Core architectural principles

1. **Keep the Host outside Electron main.** Desktop, Mobile, Web/H5, CLI, and Peer Hosts all speak one HTTP/SSE/WebSocket/Relay contract through `@ramulus/client`. Closing Desktop frees Chromium memory while the managed Host continues serving remote clients, Plans, Companion Triggers, and Relay routes.
2. **Keep `apps/host` as the sole control plane and SQLite writer.** Execution helpers and sidecars hold zero business state, never open `host.db`, never evaluate `DeviceGrant` or `AgentPrincipal` permissions, and never expose network listeners to clients.
3. **Keep execution state out of `host.db` schema.** Ephemeral runtime sockets, HMAC keys, and daemon manifests live strictly under `<RAMULUS_HOME>/host-service/`, leaving SQLite schema migrations decoupled from execution-layer evolution.
4. **Degrade gracefully on every platform.** Whenever an out-of-process holder or sidecar is disabled or unavailable (restricted containers, Portable Linux/UserLAnd, or isolated unit tests), the Host falls back cleanly to in-process execution and reports the active mode in System Doctor.

## Layered topology

```mermaid
flowchart TD
    Clients["Desktop / Mobile / Web-H5 / CLI / Peer Hosts"]
    SDK["@ramulus/client (HTTP + SSE + WebSocket + Relay)"]
    Host["apps/host (Control plane · Sole SQLite writer · Auth & Receipts)"]
    Sup["packages/host-service Supervisor (Lifecycle · Leases · Upgrades)"]
    Holder["PTY Execution Holder (Thin resident daemon · VT modes · Zero business state)"]
    Pty["Managed PTY sessions + Monotonic scrollback"]
    Relay["Agent Process Relay (Phase 2 · ACK cursor & unsplit replay)"]
    Sidecars["Runtime Telemetry · Hang Watchdog · Pruned Watcher · Service Proxy"]

    Clients --> SDK
    SDK --> Host
    Sup -. "Start / Stop / Preflight / Upgrade" .-> Host
    Host <--> |"Local private IPC (HMAC + hostId/dataEpoch)"| Holder
    Holder --> Pty
    Holder -.-> Relay
    Host -. "Fault isolation · Idle exit" .-> Sidecars
```

## Multi-Host, remote, and multi-OS constraints

### Multi-Host and multi-home isolation

| Concern | Hard invariant | Implementation contract |
| --- | --- | --- |
| **Parallel `RAMULUS_HOME` instances** | Production `~/.ramulus`, dev runs, and isolated test homes on one machine never collide | All canonical sockets, Windows Named Pipes, and OS service labels scope by `homeHash = sha256(realpath(dir)).slice(0, 12)` |
| **Independent remote Hosts** | A restart or upgrade on Host B never disturbs Host A or Host C inside a `CompositeProject` | Execution Holders are strictly machine-local and home-private; `HostDirectory` manages each authorized Host independently |
| **Timeline and rollback safety** | Restoring an older backup or resetting a home can never adopt live processes from an earlier timeline | Every Holder handshake binds `(hostId, dataEpoch, protocolVersion)`. If `hostId` or `dataEpoch` changes, the Holder refuses adoption, tears down stale-timeline PTYs, and rebinds cleanly |
| **Cross-Host orchestration** | Remote Peer Host restarts never duplicate dispatched commands or lose reports | Upstream Hosts still reconcile via original `commandId` receipts (`GET /api/receipts/:id`); the restarted target Host continues under the same authorized identity |
| **Mixed client and Host versions** | Newer clients work with older remote Hosts and vice versa | Execution Holder and sidecar details are additive diagnostics (`runtime.pty_holder` in System Doctor) with zero breaking changes to `@ramulus/client` or WebSocket terminal framing |

### Remote deployment modes

1. **Desktop-managed local Host** (macOS, Windows, Linux packages): reuses Electron's bundled Node runtime and `Resources/host/pty-holder.mjs`; survives Desktop exit.
2. **Standalone and npm remote Hosts** (`ramulus-ai`, systemd/launchd services, SSH servers, foreground `pnpm host`): never depend on Electron, AppKit, WindowServer, or graphical sessions. The PTY Holder bundles beside `host/main.mjs` with `node-pty` externalized to `host/node_modules`.
3. **Portable Linux, containers, WSL2, and Android UserLAnd ARM64**: never assume `systemd --user` or `dbus`. Holders spawn detached in their own process group; if native PTY support or holder startup is unavailable, the Host falls back to in-process mode without blocking startup.
4. **Remote LAN, Tailscale Serve, and Relay clients (Web/H5 and Mobile)**: PTY Holder runs strictly over local IPC on the Host machine. When a remote Host restarts or upgrades through `/api/host/maintenance`, the replacement Host re-adopts live PTYs with their exact `id`, metadata, and monotonic UTF-16 `cursor`, allowing WebSocket/SSE clients to resume without losing running shells or scrollback.

### Multi-OS platform matrix

| Capability | macOS (Packaged Desktop) | macOS (Standalone / SSH) | Linux (Desktop / Server) | Portable Linux / UserLAnd / WSL2 | Windows |
| --- | --- | --- | --- | --- | --- |
| **Local private IPC** | Unix Domain Socket (`<= 96` UTF-8 bytes; long paths hash into owner-only `0o700` `/tmp/ramulus-<uid>/`) | Same | Unix Domain Socket (`0o700` dir, `0o600` socket) | Same (validates dir ownership and permissions) | Named Pipe `\\.\pipe\<prefix>-<uidHash>-<homeHash>` |
| **Atomic endpoint handover** | Bind private `.p<hex>.sock` -> exclusive `link` -> probe `ECONNREFUSED`/`ENOENT` -> atomic `rename`; never unlink canonical path on exit | Same | Same | Same | Exclusive Named Pipe bind (`EADDRINUSE` fails closed) + OS handle teardown |
| **Process survival** | Detached process group (Phase 3A adds signed helper + non-persistent `launchd` job) | Detached process group; never hijacks Aqua GUI sessions | Detached process group (systemd-independent) | Detached process group; zero `systemd`/`dbus` assumptions | `detached: true` + `windowsHide: true` + unref'd stdio |
| **PTY backend** | `node-pty` inside PTY Holder (`RAMULUS_PTY_HOLDER=auto\|off`) | Same | Same | Same (in-process fallback on error) | ConPTY inside PTY Holder (`\r` command submit, surrogate-safe scrollback) |

## Phased delivery roadmap

### Phase 0 · Atomic IPC endpoint protocol (Implemented)

Implemented in [ipc-endpoint.ts](../../../packages/host-service/src/ipc-endpoint.ts) (`@ramulus/host-service/ipc-endpoint`) and wired into [agent-socket.ts](../../../apps/host/src/agent-socket.ts), [computer.ts](../../../apps/desktop/src/main/computer.ts), and [daemon-manager.ts](../../../apps/host/src/computer/daemon-manager.ts):

- **Core POSIX ownership invariants**:
  - Only a server publishing itself onto the canonical Unix socket path may replace that directory entry, and only after proving the incumbent dead via `connect()`.
  - Only `ECONNREFUSED`, `ENOENT`, or `ENOTSOCK` proves a dead socket. `connected`, timeout, `EPERM`, or `EACCES` are treated as live or indeterminate and refuse replacement (`IpcEndpointOccupiedError`).
  - Servers bind a private sibling `.p<hex>.sock` path (`0o600`), attempt exclusive `linkSync`, fall back to inode-verified probe + single-syscall `renameSync` when the incumbent is dead, and **never unlink the canonical socket path on `close()`**.
  - External daemon launchers (`ramulus-computer`) use `reclaimDeadUnixSocket()` so a slow-stopping or live daemon's socket is never blindly unlinked before spawn.
- **Windows contract**: `resolveCanonicalIpcEndpoint()` produces deterministic per-user, per-home Named Pipes, and `listenAtomicIpcServer()` relies on kernel pipe exclusivity without POSIX filesystem unlinks.

### Phase 1 · Independent PTY Execution Holder (Implemented)

Implemented across [pty-holder-protocol.ts](../../../packages/host-service/src/pty-holder-protocol.ts) (`@ramulus/host-service/pty-holder`), [pty-holder-daemon.ts](../../../apps/host/src/workspace/pty-holder-daemon.ts), [pty-holder-client.ts](../../../apps/host/src/workspace/pty-holder-client.ts), [terminals.ts](../../../apps/host/src/workspace/terminals.ts), and [host.ts](../../../apps/host/src/host.ts):

- **Lazy spawn, eager adoption, automatic idle exit**:
  - On Host startup (`RAMULUS_PTY_HOLDER=auto`, the default in `apps/host/src/main.ts`), if a Holder endpoint already exists for the current `RAMULUS_HOME`, the Host connects immediately and re-adopts surviving PTYs (filtering against active workspaces and pruning orphaned workspaces cleanly).
  - If no Holder is running at startup, no idle daemon is spawned; the Holder launches lazily on the first `terminals.create()`.
  - When a Holder has zero retained terminals and remains idle past its timeout (`RAMULUS_PTY_HOLDER_IDLE_EXIT_MS`, default 5 minutes), it exits cleanly so unused product homes carry zero extra memory footprint.
- **Mutual HMAC authentication and timeline binding**:
  - A per-home 32-byte key (`<RAMULUS_HOME>/host-service/holder/pty-holder.key`, `0o600`, created atomically with `wx`) authenticates both sides via challenge-response HMAC-SHA256 (`timingSafeEqual`).
  - Handshakes carry `(hostId, dataEpoch, instanceId)`. A Host restart keeps the same `(hostId, dataEpoch)` and seamlessly adopts live terminals; a changed `dataEpoch` forces a clean timeline reset inside the Holder.
- **Graceful Host shutdown vs explicit terminal close**:
  - `host.close()` calls `terminals.detachAll()` when backed by a healthy Holder, disconnecting IPC without killing live PTYs.
  - Explicit `terminals.close(id)`, `closeByWorkspace(workspaceId)`, and `closeByAgent(agentId)` still terminate the PTY immediately inside the Holder.
  - `observeLocalActivity()` excludes Holder-persistent terminals from `busyJobs` so idle-gated Host upgrades and `pnpm dev:host` reloads do not stall solely because a shell tab is open (in-process fallback terminals continue to count in `busyJobs`).
- **Multi-device terminal continuity & VT safety**:
  - [pty-vt-state.ts](../../../packages/host-service/src/pty-vt-state.ts) (`@ramulus/host-service/pty-vt`) keeps `pty-holder-daemon.ts` free of heavy `@ramulus/core` runtime imports while tracking DEC/xterm/kitty modes (`?1049h`, `?2004h`, `?1h`, `?1004h`, `?25l`, mouse tracking `?9`/`?1000`/`?1002`/`?1003` + `?1006`/`?1016`, `modifyOtherKeys`, Kitty keyboard stacks) and stripping terminal device queries (`DA1`/`DA2`/`DSR`/`DECRQM`/`OSC ?`/`DCS`) from retained replay so reconnecting clients restore live TUIs without injecting stale replies into the shell prompt.
  - [terminal-ws.ts](../../../apps/host/src/workspace/terminal-ws.ts) and [terminal-stream.ts](../../../packages/core/src/terminal-stream.ts) arbitrate multi-device PTY dimensions via a single **size claimant** (`claim` vs passive `update`, backwards-compatible with 5-byte legacy resize frames), preventing idle phones or unfocused panes from shrinking an active desktop TUI until the user focuses or types.
  - Opt-in interactive terminal agent activity hooks ([terminal-activity-hooks.ts](../../../packages/host-service/src/terminal-activity-hooks.ts), `ramulus terminal hooks status|install|uninstall`, and scoped per-terminal `Ramulus-Terminal-Activity` tokens on `POST /api/terminals/:id/activity`) surface `working` / `needs-input` / `finished` status dots on terminal tabs with Ctrl-C/Escape clear fallback and automatic clear on focus.
- **Diagnostics and packaging**:
  - `GET /api/system/doctor` includes `runtime.pty_holder`, `runtime.agent_holder`, and `runtime.event_loop`.
  - Packaged Desktop and standalone/npm Host builds bundle `host/pty-holder.mjs` (`external: ["node-pty"]`) and pure-Node `host/agent-holder.mjs` (`external: []`) alongside `host/main.mjs`, fingerprint both in `host/build-manifest.json`, and validate both in `verify-packaged-host.mjs`.
  - Set `RAMULUS_PTY_HOLDER=off` or `RAMULUS_AGENT_HOLDER=off` to force in-process execution at any time.

### Phase 2 · External Agent Process Relay & ACK Cursor (Implemented)

Implemented across [agent-relay-cursor.ts](../../../packages/host-service/src/agent-relay-cursor.ts), [agent-relay-protocol.ts](../../../packages/host-service/src/agent-relay-protocol.ts) (`@ramulus/host-service/agent-relay`), [agent-holder-daemon.ts](../../../apps/host/src/agents/agent-holder-daemon.ts), and [agent-holder-client.ts](../../../apps/host/src/agents/agent-holder-client.ts):

- **Sequenced line journal with unsplit-item retention (`RelayedAgentAckCursor`)**:
  - `agent-holder-daemon` holds long-lived stdio/NDJSON child processes across Host restarts over Phase 0 atomic IPC (`agent-holder.sock` / Windows Named Pipe `ramulus-agent-*`) with mutual HMAC-SHA256 authentication and `(hostId, dataEpoch)` timeline binding.
  - `RelayedAgentAckCursor` + `JsonLineItemAckFloor` distinguish `ackedSeq` from `keepFrom` (the earliest line of any currently-open streamed item/tool-call) and require durable persistence confirmation (`durable()`) before advancing the release floor. On Host restart, `replay` delivers uncommitted open items whole from `keepFrom` without duplicating committed history or splitting in-flight tool calls.
  - Under ring high-water backpressure (`askAck`), forced cuts release the buffer cleanly while reporting affected `cutKeys`.

### Operational resilience & transport hardening (Implemented)

- **Cross-platform File Watcher & Git concurrency limiter**: [watcher.ts](../../../apps/host/src/workspace/watcher.ts) uses ignore-pruned directory-only watches on Linux (avoiding Node's JS-level `fs.watch({ recursive: true })` inotify exhaustion), caps concurrent async `lstat` calls at 32, verifies `.git` watches via an ephemeral canary probe, degrades automatically to exponential-backoff polling (`5s -> 60s`), and exposes generation-fenced awaited teardown barriers (`dropWorkspaceAsync` / `closeAsync`). [git-limiter.ts](../../../apps/host/src/workspace/git-limiter.ts) caps concurrent Host `git` subprocesses (default 4) with queue-wait/execution latency telemetry.
- **Event loop monitor, Hang Watchdog & zero-idle Resource Telemetry**: [event-loop.ts](../../../apps/host/src/runtime/event-loop.ts) monitors event-loop lag (`monitorEventLoopDelay`), [hang-watchdog.ts](../../../packages/host-service/src/hang-watchdog.ts) runs a dedicated `worker_threads` + `SharedArrayBuffer` heartbeat watchdog with blocking-call breadcrumbs for Host and Electron Main (suspended cleanly across OS sleep), and [resource-telemetry.ts](../../../apps/host/src/runtime/resource-telemetry.ts) (`GET /api/runtime/telemetry`) collects bounded, fixed-group, `(pid, startTimeMs)` process metrics with zero background polling when unsubscribed.
- **Worktree Service Proxy & Command Output Hub**: [service-proxy.ts](../../../apps/host/src/workspace/service-proxy.ts) routes `<service>--<branch>--<project>.localhost` (with RFC 63-char deterministic hash truncation and IPv4/IPv6 loopback probing) for HTTP and WebSocket upgrades exclusively to registered local loopback ports (`/api/service-proxy/routes`). [command-output-hub.ts](../../../apps/host/src/agents/command-output-hub.ts) provides throttled out-of-band live command output streaming (`GET /api/agents/:id/commands/:toolUseId/output`) and UTF-8-safe 64 KiB wire-boundary capping (`capWireToolOutput`).
- **Client foreground recovery & RelayMux channel isolation**: [store.ts](../../../packages/client/src/store.ts) runs a 3-second foreground liveness probe (`GET /api/health`) on `visibilitychange -> visible` to fast-reconnect OS-suspended sockets and applies exponential backoff (`1s -> 30s`) to failed silent conversation catch-up. [mux.ts](../../../packages/relay-transport/src/mux.ts) isolates per-virtual-channel receive overflows (`RelayChannelOverflowError` + `MUX_FRAME.reset`) so one stalled stream never tears down sibling channels sharing a physical Relay/Peer link.

### Phase 3 · macOS Stable Helper (Planned)

- **Phase 3A (macOS packaged Desktop only)**: Bundle a signed `Contents/Helpers/Ramulus Host.app` sharing the main app's Bundle ID, Team ID, and per-arch Mach-O `LC_UUID`, APFS-cloned to `<RAMULUS_HOME>/host-service/macos-helper-<cdhash>/app.noindex/` and launched via non-persistent `launchd` jobs with `AssociatedBundleIdentifiers` so macOS TCC (Desktop/Documents/Downloads/Full Disk Access) and Local Network grants stay intact across automatic Desktop updates.

## Verification matrix

- **Socket ownership races (POSIX & Windows)**: verify `IpcEndpointOccupiedError` on live endpoints, refusal to delete live or indeterminate sockets, dead-socket atomic `rename` replacement, and zero socket deletion when a slow-exiting incumbent finishes `close()` after handover.
- **PTY survival across Host restart**: spawn a real PTY running a live shell/counter, restart the Host process against the same `RAMULUS_HOME`, confirm the replacement Host adopts the exact terminal `id` with matching PID and uninterrupted scrollback cursor, confirm `write`/`resize`/`signal`/`rename`/`close` still work, and confirm `dataEpoch` change triggers clean timeline reset.
- **Fallback and packaging**: confirm `RAMULUS_PTY_HOLDER=off` and unreachable/broken holder entries fall back to in-process PTYs cleanly, and verify `host/pty-holder.mjs` bundling and manifest verification pass.

## Open questions

- Should Phase 1 later offer an optional thin Rust PTY Holder binary (sharing the exact same `PTY_HOLDER_PROTOCOL_VERSION = 1` wire protocol) for ultra-low-memory Linux ARM64 / VPS targets?
- In Phase 2, which external Agent adapters should opt into Process Relay first, and what per-run frame buffer cap best balances weak-network / slow-migration handoff against Host memory pressure?
- For Phase 3A, what minimum macOS deployment floor and local self-signed development certificate policy should gate the signed Helper copy path?
