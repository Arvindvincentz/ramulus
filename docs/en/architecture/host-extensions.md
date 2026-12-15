# Host extensions

[简体中文](../../zh-CN/architecture/host-extensions.md) · [Architecture](../../../ARCHITECTURE.md) · [Computer Control](computer-control.md)

An extension declares an ID, capability kind, implementation version and contract version (`EXTENSION_CONTRACT_VERSION = 1`). The Host validates the manifest at registration and rejects duplicate IDs. The registration supplies a typed capability used by a Host service. Clients read manifests and status through the Client SDK.

| Kind | Capability | Effect owner |
| --- | --- | --- |
| Agent | Native executor adapter | Host Agent runtime owns admission, permissions and sessions |
| Computer | Readiness probe, endpoint discovery and V2 streaming/input backend (`Ramulus Computer`, `id: "computer"`) | Host `ComputerCoordinator` + `MediaBroker` own sessions, tickets, leases, handoff, emergency stop and audit; Desktop owns the embedded daemon lifecycle when present |

Current registrations are built in and trusted. The manifest version tracks the integration code. The software status tracks the Agent CLI or `ramulus-computer` daemon version separately. Agent software upgrades publish a new selection for future native process launches. Existing sessions keep their running processes.

## Ramulus Computer extension (`id: "computer"`)

The `computer` extension connects the Host to the integrated MIT-licensed `ramulus-computer` daemon via `PersistentIpcClient` (a persistent Control JSON-RPC channel over UDS / Windows Named Pipe plus a dedicated binary Media Pipe). When already connected, `probe()` queries `PersistentIpcClient` directly without spawning subprocesses, falling back cleanly to CLI status probing only when disconnected. See [Ramulus Computer Control](computer-control.md) for the full V2 protocol, media paths, and Workbench/Mobile architecture.

- **Single authority (`ComputerCoordinator` & `MediaBroker`):** Clients and Agents never connect to `ramulus-computer` directly. All observation, target selection, input delivery, recording, handoff, and settings live behind Host HTTP/WS/WebRTC endpoints (`/api/computer/*`), backed by durable SQLite tables (`computer_sessions`, `computer_audit_events`, `computer_settings`).
- **Scoped authentication:** Local operators, paired browsers, `Ramulus-Device` peers (gated by `computer.view` and `computer.control`), and loopback `Ramulus-Agent` sessions (gated by `computer.*` capabilities and `AgentGrant.computerScope`) are authorized explicitly by the Host. Loopback Binary WebSocket connections require a single-use, 30s TTL opaque `stream-ticket` plus `Origin` validation.
- **Single-writer input lease & preemption:** At most one active `ComputerInputLease` exists per session/target. Authorized human operators (`local-operator` or `DeviceGrant` with `computer.control`) can preempt any Agent lease immediately.
- **Atomic geometry & `down/up` verification:** Native pointer actions carry `(nx, ny)` normalized coordinates and `geometryEpoch`. Window resizes, moves, or Space changes increment `geometryEpoch` and atomically reject stale actions before native dispatch.
- **Deterministic revocation & `input_unknown` safety invariant:** Closing or dropping a WebSocket/WebRTC control connection revokes the active lease within milliseconds (`revokeOnDisconnect`). If the daemon reports `input_unknown`, the Host immediately revokes the lease, writes an `outcome: "unknown"` audit record, and requires fresh user admission before further input.
- **Emergency stop & human handoff:** `emergencyStop` immediately revokes all active input leases, cancels in-flight `batch`/`script` RPC calls via `$/cancel`, transitions the session to `stopped`, and persists an audit record. Sensitive prompts/password fields trigger `handoff_waiting` (`computer.handoff.requested`), blocking Agent progress until an authorized human explicitly resolves and resumes (`computer.handoff.resume`).
