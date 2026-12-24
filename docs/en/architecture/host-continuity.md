# Host stability, upgrades and recovery

[简体中文](../../zh-CN/architecture/host-continuity.md) · [Documentation](../index.md) · [Execution layer](host-execution-layer.md) · [Clients](clients.md) · [Agent integration](agent-integration.md)

**Status · Implementation and recovery targets.** The current work uses the existing SDK, supervisor and Host process. A persistent forwarding endpoint and independent Agent processes remain future options.

**Users should always have answers to three questions.** What can I keep doing? Did my last message go through? Do I need to do anything? When the system can recover on its own, let people keep working.

| Priority | Near-term outcome | Acceptance criteria |
| --- | --- | --- |
| P0 · Availability | Keep working connections and isolate a slow request, Agent or remote failure | Other Hosts remain readable and writable. At most one primary notice per incident |
| P0 · Data and delivery | Resume migrations, retain the original backup and reconcile sends | No competing writers, silent rollback or duplicate sends on reconnect. Edits stay available within their authorized scope |
| P0 · Quiet maintenance | Preserve reading through routine migrations and restarts. Open Host details on demand | Recovery uses no overlay, forced navigation or success notice. Drafts and reading position survive |
| P1 · Guided recovery | Unify startup, waiting for idle, upgrades, recovery and Host management | Reopen the same operation after leaving the page. Take users straight to the relevant action when intervention is necessary |
| Under evaluation | One stable endpoint per product home, with a separate runtime for long jobs if justified | Open a separate design review only if measured downtime or interruptions persist |

[Outage prevention](#prevent-outages-and-contain-failures) · [User experience](#foreground-experience-and-guided-recovery) · [Multiple Hosts](#multiple-hosts-and-connection-handoff) · [Message status](#delivery-and-agent-recovery) · [Database migration](#database-migration-and-recovery) · [Acceptance](#delivery-and-acceptance) · [Future options](#future-options)

## Baseline and ownership

Installed builds may differ. The behavior below distinguishes the original incident baseline from recovery targets. Only the implementation sections describe guarantees of the current changes.

| Owner | Existing capabilities | Near-term responsibility |
| --- | --- | --- |
| [Host service](../../../packages/host-service/README.md) | A Supervisor per product home, exclusive leases, local operation records, idle deferral, liveness probes and bounded recovery | Decide when to wait, restart or stop retrying a managed instance. Explain local progress while the business API is unavailable |
| [Host](../../../apps/host/README.md) | Authorization, database, command receipts, events, run records and automatic recovery policy | Sole business writer. Own migrations, scheduling, native outcome checks and permissions |
| [Client SDK](../../../packages/client/README.md) | `HostDirectory` maintains independent state, connections, caches and event cursors per authorized source | Coalesce recovery per source, discard stale results and present stable, explainable state |
| [Workbench](../../../packages/workbench-ui/README.md) | Cached conversations, drafts, connection notices, local service card and remote list | Preserve the workspace, consolidate notices and restrict only affected actions |
| [Desktop](../../../apps/desktop/README.md) and [CLI](../../../apps/cli/README.md) | Manage the service through a local control interface. A managed service can outlive Desktop | Verify the local session and expose narrowly scoped service operations. Keep management credentials out of the renderer |

Business requests still go directly from the Client SDK to the target Host. Each local Supervisor manages only the processes it owns. Remote lifecycle belongs to the remote machine. Relay forwards connections. Project aggregation is for presentation. Losing any one machine should leave the others usable.

## Prevent outages and contain failures

### Handle each failure at its narrowest scope

Track connection, synchronization, feature and individual command state separately. Choose the notice according to what the user is doing. A model lookup timeout cannot establish that a Host is offline. A heartbeat cannot confirm that a message was delivered.

| Verified signal | Affected scope | How to stay usable |
| --- | --- | --- |
| A read times out, hits a rate limit or fails to decode a record while events still arrive | Request or resource | Keep the last authorized result with its age and retry on demand. Isolate skippable bad records. Explain incompatible core protocols separately |
| An Agent fails to start, an auth probe times out or model discovery returns partial results | Host, executor and account | Isolate probes and release timed-out slots. Other Agents can still send. Ask for sign-in only on positive evidence of logout |
| One network path stalls or drops | Current route | Keep a usable route and verify candidates concurrently. Keep the working connection on failure and switch only that source on success |
| Several remote Hosts become unreachable and the device reports it is offline | Device network | Pause futile remote polling. Show one network notice only when it affects the current action. Preserve loopback and reachable sources. Stagger wake-up when online |
| Local status times out while process probes succeed | Local observation endpoint | Show an unconfirmed status and retain work and scheduled restarts. A timeout proves neither idleness nor exit and cannot justify forced termination |
| A managed process has verifiably exited or remains unresponsive | That managed Host | Give the Supervisor exclusive control of recovery. Respect explicit stops, backoff and crash limits. Other clients observe |
| Revoked access, identity mismatch or reduced permissions | Affected authorization scope | Immediately deny unauthorized reads and writes, purge invalid caches and subscriptions and offer verification. Ordinary network loss stays on the transient path |

### Keep local failures from taking down the process

- **Recover essentials first.** Reuse `runIsolated`, `runIsolatedAsync` and `safeSlice` from the [Host health registry](../../../apps/host/src/runtime/resilience.ts). Contain failures in model probes, push, extensions, peer discovery and optional snapshot sections. Mark missing sections temporarily unavailable. Keep valid authorized results and prevent an empty fallback from overwriting them. Block affected operations whenever identity, permissions, leases, critical transactions or receipt consistency cannot be guaranteed.
- **Bound slow consumers.** Keep the bounded queues in [event streaming](../../../apps/host/src/server.ts) and drop reconstructible deltas first. If a subscriber still falls behind, disconnect just that subscriber and let it catch up from the durable cursor. Preserve committed business events, other connections and bounded memory per client.
- **Reduce load before an outage.** Observe event loop lag, queue wait, database contention, memory and child process count together. Under sustained pressure, pause expensive background work and temporarily reject new low-priority tasks with retry guidance. Restore capacity gradually after metrics stabilize to prevent oscillation. Limit process recovery to confirmed unresponsiveness or exit of a managed process. Preserve fatal error evidence and shut down safely.

### Bound retries and load

1. **Keep one recovery loop.** Coalesce stream loss, wake, unlock, manual retry and foreground transitions per source in the existing [connection loop](../../../packages/client/src/store.ts). Views observe the same progress. Manual retry can wake a probe once without spawning a loop or clearing crash limits. Serialize service operations in the Supervisor.
2. **Protect working routes.** Distinguish request latency, stream liveness, authentication and application readiness. Keep healthy SSE through one HTTP timeout. Use each route’s heartbeat cadence and discount system sleep. Retain backoff across streams that immediately close. Reset it after valid data or sustained stability.
3. **Reserve capacity for interactive work.** Bound concurrency per Host and across the client. Reserve slots for connection verification, stop, approvals, the visible conversation and receipt checks. Shed prefetch, full history, bulk model probes, thumbnails and indexing first. Give slow executors independent deadlines. Cancel obsolete reads and release slots on completion, timeout and disposal.
4. **Recover gradually.** Reuse exponential backoff with jitter. Share reads for the same source, authority and resource. Bound total duration and attempts across transport, SDK and component layers so retries cannot multiply. Respect server retry hints. After repeated failures, probe infrequently. Prioritize the visible source and conversation, then stagger other sources and background refreshes while preventing starvation.
5. **Group related errors.** Group by source, cause and unresolved interval. Record first and last occurrence and affected count. Show at most one primary notice for a shared incident and explain disabled actions in place. Keep definitive rejections, approval requests, unsaved edits and uncertain commands visible individually. Clear transient notices on recovery without a series of success notifications.

**Example.** Several tabs on a remote Host time out while the local Host remains healthy. Someone working locally sees the status only on that Host’s row. Back in the remote conversation, messages and the draft remain visible. When sending is blocked, explain that editing is still possible beside the composer. Fetch only missing data for that source after recovery. If the send response was lost, the individual message still says “Checking whether your message was sent” until reliable evidence arrives.

## Foreground experience and guided recovery

### Let people keep working

**A routine migration, restart or route change should require no attention.** Sending remains available while waiting for idle. Explain an actual limitation beside the affected action. Give reasons on request. A new background phase, elapsed time or an unrelated machine going offline cannot trigger an overlay by itself.

- **Working normally.** Keep the workspace, messages, composer, reading position and focus. An upgrade that succeeds in the background should leave people in the same conversation. Keep the machine name when needed to identify the target in a multi-machine workspace. Tuck away persistent “Connected” badges, fleet counts, routes, latency, step counters and success notifications.
- **Waiting.** Reuse the button or an existing fixed spot on the composer toolbar. Give one sentence and at most one action. Keep editing available and disable only operations that depend on the service. Report draft or attachment retention failures honestly. Never claim that unsaved input is saved.
- **Making a decision.** Explain the impact and next step for low space, invalid authorization, unavailable backups, uncertain delivery or possible data loss. Ask for confirmation only when a risky action actually needs a decision. Keep uncertain delivery next to its original message until reliable evidence arrives.

### From opening a workspace to sending again

| Situation | Default view | After user interaction |
| --- | --- | --- |
| Waiting for idle, checking a better route or reconnecting a different machine | Keep sending. The current thread gets no banner, spinner, dialog or sound | Show a short status on the relevant row when the machine list opens. Keep cancellation and immediate restart in details |
| Migration or recovery with readable content | Show the authorized conversation first. Keep the composer editable. If sending is blocked, use the existing button position for “Getting ready” without automatic queuing | On a send attempt, immediately say “Unsent. Your text is still here.” Restore “Send” when ready and let the user choose when to send |
| Opening with no displayable content | Retain the shell and usable navigation with a brief placeholder in place. If waiting is necessary, say only “Preparing your workspace” | Let the user inspect progress or open a usable workspace. Avoid false first-run pairing, empty projects or sign-in flows |
| User requested a restart or update | Acknowledge immediately in place with “Scheduled” or “Updating”. Allow navigation away | Return to the same operation. Show progress, cancellable waits and affected work here only |
| Low space requiring action | Show “Low space on this computer. Sending is unavailable.” with “See options” in the affected area. Leave other workspaces unchanged | Expand for space needed, backup status and “Check again”. Continue the original operation after validation |
| Submission lost its response | Show “Checking whether your message was sent” on that message. Suppress restart cards and resend controls | Check only the original receipt, keep newer drafts and update in place when the outcome is known |
| Background work completed | Refresh content in place, enable actions and retire the waiting hint. Skip connection, migration and restart success notices | Make the machine’s operation history available on demand |

**Copy and timing.** Reuse [connection state](../../../packages/workbench-ui/src/host/use-connection-state.ts) and the SDK’s 5-second silent grace period. Keep the neutral placeholder after 150 ms for an empty reader. Only after 5 seconds of actual waiting may the affected control add “Getting ready. You can keep editing.” After 15 seconds without reliable progress, offer “View progress” or “Retry connection” to someone still waiting. Avoid repeated restart prompts for an advancing migration. These proposed display thresholds cannot trigger a full-screen error. Confirmed risks, write restrictions and feedback on deliberate actions take effect immediately.

### Avoid repeating one incident

1. **Use the current source.** Today `useConnectionOverview` can pick `degradedRemote` for the top-level indicator while the local connection is healthy. Derive workspace availability from `activeSource`. Summarize only without a selected source. Exclude deliberately paused sources from failures. Consider full-page recovery only when every source is unreachable and no authorized content can be shown.
2. **Choose one surface.** Prefer the original message or active control, followed by an empty workspace and then a management view the user opened. With content already visible, the [local recovery banner](../../../packages/workbench-ui/src/host/ConnectionControls.tsx) cannot open solely because `startingDetail` is present. Phase changes must not repeat dialogs or notifications or steal focus on desktop, narrow screens, split panes or multiple windows.
3. **Group one maintenance operation.** Associate startup, backup, migration, verification and reconnection by source and operation ID. Prefer trusted local progress over generic connection failures for that source. Reserve raw `describeStatus` messages, versions, process IDs, logs and step names for authorized diagnostics. Use “Connecting” when evidence is limited. Avoid guessing a remote cause.
4. **Keep editing stable.** Keep the input mounted with selection, IME composition, attachments and reading anchor intact. Status changes cannot move the thread or trigger repeated announcements. Keep details collapsed across successive steps when dismissed. Clearly surface newly elevated risks. Follow [design guidance](../../../DESIGN.md) and [localization rules](../engineering/i18n.md) for keyboard, screen readers, touch, long names, both themes and reduced motion.

### Host management and restart flow

- **Unify entry points.** Reuse the [local card](../../../packages/workbench-ui/src/settings/host/LocalHostCard.tsx), [remote list](../../../packages/workbench-ui/src/settings/host/HostConnections.tsx) and connection popover under Settings → Host & connections and Settings → My Hosts. Lead with machine name, availability, impact and one primary action. Expand for route, version, last success, recovery history and redacted diagnostics.
- **Keep startup usable.** Allow access to settings and paired remotes without a local connection. Show “Local Host stopped” and “Start” after an explicit stop. Preserve that choice across app launches. Label externally managed instances with their owner and “Check again”. Prefer a safe port change on conflict. Block takeover, lock removal and termination when identity is uncertain.
- **Default to waiting for idle.** Expand details to see active tasks, pending approvals, terminals, Browser and Computer work. Keep accurate totals when summaries are truncated. Treat unknown counts as unknown. Allow cancellation of scheduled restarts. Honor auto-upgrade preferences and per-build pauses. Keep waiting if new work arrives, with a link to inspect persistent activity.
- **Obtain informed consent for immediate restart.** Show the machine and affected tasks. Explain possible checks for unfinished tools. Revalidate instance, target build, permissions and activity around confirmation. Review again if risk changes. Close admission before draining. Cancelling a wait cannot abort a committing migration.
- **Make progress recoverable.** Show actual local stages only in the operation details the user opens, from checks through waiting for idle, closing the old instance, backup and migration, verification and session recovery. Skip irrelevant stages. Keep the operation ID before submission. Reopening the view, losing an acknowledgement or using multiple windows should lead to the same record. List unresolved work separately once the service is ready.
- **Give failures a way out.** Let managed recovery handle isolated exits. Pause after repeated crashes and show the latest cause, “Troubleshoot” and a conditional retry. For unreachable remotes, offer reconnection, path inspection and guidance for contacting that machine’s operator. Keep factory reset, database deletion and re-pairing out of general retry flows.

The [CLI](../../../apps/cli/README.md) uses the same local semantics. `ramulus host status --json` only observes. Schedule with `ramulus host restart --when-idle` and cancel the wait with `ramulus host restart --cancel-deferred`. For immediate changes, preview with `ramulus host review <start|stop|restart>` and confirm with `ramulus host apply <review-id>`. If the acknowledgement is lost, recover the original operation with `ramulus host original <review-id> --json` to avoid a second submission.

### Web Host maintenance

A Web client can maintain a **running, managed Host** under Settings → Host & connections (My Hosts in the remote-only shell). Select the machine and open Host maintenance. Check the displayed machine, build, running Agents, pending work and background jobs before confirming. **When idle** waits for consecutive idle observations and a final reservation. The page can close while the supervisor waits. Cancel the wait before the switch starts. **Now** may interrupt work and briefly disconnect all clients. A change in risk requires another review.

- **Paired device.** On the target computer open Settings → Device pairing → Authorized devices. Edit the paired device, grant full administrator access and enable Host maintenance. The switch defaults to off, including on existing devices. Invitations cannot enable it. Removing administrator access clears it. Operators can also use the [CLI](../../../apps/cli/README.md). A grant limited to selected workspaces cannot qualify. Relay access still requires a grant that allows Relay.
- **Host-served Web.** Pair the browser at the Host’s own address. Direct loopback sessions qualify automatically. LAN and proxied sessions require the existing step-up check. A development proxy’s bearer token cannot authorize maintenance.
- **Availability.** Upgrade older Hosts and supervisors locally once. A foreground process needs to be started as a managed service on the computer. Start a stopped Host there as well. Web cannot take over another process or open the supervisor’s private control endpoint.

### Independent Host updates

On **Desktop**, select the running managed local Host under Settings → Host & connections and choose **Host updates → Check for updates**. Review the version and timing to authorize the download. Automatic switching when idle covers installed builds. On supported Stable, Beta and Nightly installations, **Download Host patches automatically** controls [signed patches](../engineering/releases.md#signed-release-policy). New installations start with both options on. Existing profiles keep their choices. Turning off idle upgrades also disables patch downloads. Manual mode and the update pause suspend automatic patches. The supervisor checks every 15 minutes and requires fresh approval from the signed feed before switching. A database migration requires a manual update. An authorized Web client can also maintain the same Host. A Desktop built before independent updates needs one signed Desktop upgrade to gain this capability.

For automatic patches, Nightly uses only its [dedicated manifest](../engineering/nightly-builds.md#update-sources-and-files). Stable and Beta require the current channel index. For manual Stable and Beta checks the supervisor selects a compatible native archive from `https://releases.ramulus.dev/channels.json` (falling back to immutable official `v*` or legacy `npm-v*` GitHub Releases). A Desktop-managed Host also requires an explicit matching `desktopHostProtocol` declaration ([release scopes](../engineering/releases.md#release-scopes)). If only a Desktop installer update is available, install it through the signed Desktop updater. Stable Hosts stay on stable releases. Beta Hosts can also upgrade to a newer stable version. The supervisor verifies the platform, trusted download origin, size, SHA-256 digest, archive contents and extracted files. Development and custom services can switch to a compatible build already installed locally.

The selected build includes the service and its Web files for this profile. Desktop, the [global npm launcher](../../../scripts/npm/README.md) and ramulus.app update separately. Reopening an older compatible Desktop keeps the selected Host. A newer bundled Host can supersede it after a successful start.

The [SDK](../../../packages/client/README.md) targets the selected Host directly. Version 1 of `/api/host/maintenance` uses GET for status with an optional operation ID and POST for check, review, apply and cancel. The Host checks identity, data epoch and live authority. A 90-second review binds the requester, instance, action, timing and target. The supervisor chooses the executable, checks database compatibility and confirms authority again before switching. A revoked permission invalidates queued work. The browser saves only the operation ID in tab storage for that source. After disconnection it queries the original receipt without replaying the command. If the outcome remains unknown, check the original operation locally before retrying.

The supervisor saves the selection after authenticated startup. If startup fails and the new process has definitely exited, it can try the previous build once. Recovery and manual rollback require intact files and a successful read-only check of the current database. A schema upgrade retires the rollback option. An ambiguous shutdown requires local inspection. If the database is too new for the previous build, keep it and install a compatible newer Host. Switching executables never restores an older database.

## Multiple Hosts and connection handoff

### When state can be reused

Bind each operation to its original source, authority and resource. `hostId` and the paired public key establish remote identity, `dataEpoch` identifies the data timeline, `grantId` separates authorized caches and `instanceId` identifies the running process. Addresses, ports, display names, repository names and project groups cannot prove identity. Normal restarts may change the instance. A forward migration should preserve the data timeline.

| Observation | Client behavior | Write constraint |
| --- | --- | --- |
| Only the route changed, with the same source, authority, timeline and instance | Keep the working path until the candidate proves its signature, device access and instance. Resume at the last applied durable event cursor | Let in-flight requests return and look up original receipts if responses are lost. Route switching cannot replay writes |
| Changed `x-ramulus-instance-id` or cursor rejection with `410` | Retire the old stream, get an authorized snapshot, refresh active conversations and catch up from that snapshot. Preserve the usable reading context | Verify readiness for writes on the new instance before admitting new work. Reconcile earlier commands individually |
| Identity or `dataEpoch` changed | Stop reusing old caches, cursors and pending operations. Require verification. Prevent restored backups from reviving old permissions | Block delivery of old commands across timelines |
| Credentials rotated or device permissions changed | Refresh credentials under the same grant through existing mechanisms. Invalidate on confirmed revocation, final `401` or `host_identity_*`. Purge newly inaccessible content on narrowing | Recheck the target grant. Block automatic retries under another device, Host or operator |
| Suspect candidate address, older peer missing capabilities or pinned route | Discard untrusted candidates and honor route selection. Show only verifiable information for compatible older versions. Show connection status if progress is unavailable | Suspend writes when the current source cannot be verified. Preserve all verification requirements |

Reuse current connection objects, cache invalidation markers and cancellation signals in the [remote transport](../../../packages/client/src/remote-host.ts) and [source directory](../../../packages/client/src/host-directory.ts). Before applying late SSE events, snapshots, model lists, timers or errors, check the source, connection, authority, instance and request revision again. An obsolete callback cannot mark a recovered source offline. Route late receipts only to reconciliation of their original commands. Never automatically replay native input, terminal keystrokes, file uploads or remote control actions from a retired connection. This work can proceed without a new global generation protocol.

### A multi-machine example

Local A and remote B belong to one `CompositeProject`. There is also a remote C. When B loses its LAN path, automatic mode can verify available Tailscale, configured HTTPS or Relay paths. If B remains unreachable, restrict only its workspaces. A and C can still send. Opening A means working elsewhere. B’s drafts and commands remain bound to B. Web, H5 and Mobile can recover their available sources independently without a local Host.

Only graph nodes that depend on B wait for it. After restarting, the coordinator looks up B’s receipt with the original command ID, rechecks source and destination authority and retains recorded cancellation decisions. A late create result can fill in a remote Agent reference while preserving cancellation. B confirms its own execution and stop outcomes. While disconnected, show the last known remote state without claiming that work stopped or migration began.

## Delivery and Agent recovery

### Distinguish delivery from completion

| Evidence | What people see | Permitted recovery |
| --- | --- | --- |
| Still editing or definitely never left the client | “Unsent” | Keep text and attachments for explicit send after recovery. Avoid promising general offline dispatch |
| Submission attempted, response lost | “Checking whether your message was sent” | Query `GET /api/receipts/:id` on the original Host under the original authority. A missing receipt cannot rule out execution. Withhold ordinary resend while uncertain |
| Receipt confirms acceptance, waiting for dispatch | “Received. Waiting to run.” | Associate the original `commandId`, turn, queue entry or run. Follow actual status. Consume only the corresponding draft revision |
| Dispatched with unresolved native outcome or `outcome_unknown` receipt | “Checking the previous task” | First use `agent.reconcileUnknown` in `check` mode to inspect native history. Backfill completed results. If unresolved, surface the recovery policy and risk |
| Definitive rejection or confirmed startup failure before dispatch | “Couldn’t start. Restore original message.” with the specific cause | Restore to a draft without overwriting newer edits. Let the user send after review and retain diagnostics |
| Confirmed interruption, stop or pending human decision | Distinguish “Interrupted”, “Stopped” and “Waiting for confirmation” | Resume eligible work under policy. Honor explicit stops, archive, approvals and questions |

Separate local service operation receipts from business command receipts. The latter bind the original authority, normalized input and `commandId`. Reuse that entire binding only for an explicit retry of the same operation when its contract allows it. Edited input represents new intent. Allow drafting and work in other conversations during reconciliation. Explain potential outstanding external effects before explicit `workRun.release`. Release alone cannot prove completion.

[Host auto-resume](../../../apps/host/src/application/agents/auto-resume.ts) alone decides whether to continue work. Current [policy](../../../packages/core/src/auto-resume.ts) supports `off`, `safe` and `aggressive`. The default `aggressive` mode may continue an unresolved turn after checking it. Show the actual policy, countdown, cancellation and outcome. Retain per-conversation overrides, authorization checks, freshness windows and retry limits. Distinguish persisted, undispatched `held` runs, pending follow-ups and unsubmitted drafts. The first two follow the Host’s scheduling and reconciliation results. Client reconnection cannot initiate continuation or resubmit the original text.

### Native Agents and login sessions

- **Codex** may fail to load configuration during thread creation with `Failed to synchronize managed preferences`. With confirmed pre-dispatch failure, say “Codex couldn’t start. Your message was not sent.” Keep the text and a link to check the local session. `-32600` alone is insufficient for this diagnosis. Preserve diagnostics for other protocol errors.
- **AGY** should show “Unable to verify sign-in for now” when a process, timeout or session access failure interrupts its login probe. Guide users to sign in on confirmed logout. For **Pi**, retain a timestamped verified model list for the same account on a state probe failure and recheck in the background. Clear stale data on account change, permission change or an authoritative empty catalog. Apply the same classification across executors using their own protocol evidence.
- **Several executors failing together** warrant checking shared environment, resource pressure and login session first. Offer one Host-level recommendation. The main worktree’s [macOS session handling](../../../packages/host-service/src/mac-session.ts) lets a verified graphical login start new children via a [temporary launcher](../../../packages/host-service/src/session-launch.ts) while the old instance is busy. Existing turns stay in their original processes. Replace the Supervisor when idle. Failed identity probes, SSH and headless sessions cannot initiate graphical takeover. On launcher loss, invalidate associated idle sessions and obsolete probes and verify before reuse.

## Database migration and recovery

### Current guarantees and gaps

The [database definition](../../../apps/host/src/storage/db.ts) and [migration runner](../../../apps/host/src/storage/migrations.ts) define the supported range, v17 through v30 at writing. A fresh empty database initializes directly. Upgrading an existing file checks the chain and estimated backup space, then uses `VACUUM INTO` for a consistent snapshot including committed WAL data. Each version has its own `BEGIN IMMEDIATE` transaction for changes, the `schema_migrations` row and `PRAGMA user_version`. Steps that disable foreign keys check them before commit.

**The first verified backup stays protected during retries.** A failure at v24 can leave v23 committed. The [upgrade journal](../../../apps/host/src/storage/upgrade-backup.ts) records the database owner, identity and timeline when available, operation ID, path, digest and committed version outside the business database. Recovery verifies the snapshot and reconciles the committed version with the ledger and critical structures before continuing at v24. Only a v17 database with the expected legacy tables may lack a ledger. From v18 onward the ledger must start at direct initialization or at the first migration from v17. Automatic and explicit pruning require a settled, owned, unchanged snapshot. Unattributed older files may need manual review. The [supervisor](../../../packages/host-service/src/supervisor.ts) extends the startup deadline on distinct progress. Step counts advance after commit.

### Isolated reproduction before the fix

Using the [existing v17 fixture](../../../apps/host/src/storage/migrations.test.ts) and the real `openDb` migration chain, inject failures before the v24 step commits in isolated file databases. Check the version, ledger, sample Agent and database integrity on reopen and inspect rolling backups separately. The table records the behavior before the fix, using synthetic data.

| Action | Observed result | Risk to address |
| --- | --- | --- |
| Throw after v24 writes or exit the child process at that point | Both cases reopen at v23 with committed rows for v18 through v23 and `host.db.pre-v17.bak` | A reported step may still be uncommitted |
| Retry from v23 and fail again at v24 | Still at v23, only `host.db.pre-v23.bak` remains in rotation | The original recovery point is gone before the upgrade succeeds |
| Remove the fault and retry | Steps resume at v24 and reach v29. Sample data and integrity checks pass | Forward recovery and retention of the original recovery point are independent guarantees |
| Upgrade separate `host.db` files from v17 in sequence with the same explicitly configured backup directory | Both business databases remain intact. The single matching backup belongs to the last database upgraded | The old filename allowed different product homes to overwrite each other’s backups |

### Upgrade sequence

1. **Preflight while the old service is usable.** Read the target build’s supported range, migration chain and runtime requirements. Screen against the version the current Host reports. Estimate space for backup, database, WAL, temporary tables and indexes, combining peaks on shared volumes. Check writability and build integrity. On failure, keep a working service available and pause this automatic upgrade. Mark unsupported preflight on older builds as unknown and perform authoritative checks under exclusive ownership.
2. **Enforce a single writer.** Record operation ID, original instance, expected identity and target build. Once idle, atomically close admission and recheck active work. Back out of draining if conditions change. Require closure of the old process and managed resources and release of the business database lease before the replacement acquires it. Recheck disk, version and identity before admitting writes or scheduling work. A free port or historical PID cannot establish ownership.
3. **Pin the first valid backup.** Name it by database identity, timeline and upgrade operation. Write a temporary snapshot privately. Check readability, identity, version, integrity and digest before durable publication and registration as protected. Keep a persistent upgrade record outside the business database so retries and process replacement can find it. Repeated failures, databases sharing a basename and backup directory, rotation and age-based pruning must all preserve it. Keep files and request verification when protection is uncertain. Collect only after successful validation, operation settlement and retention expiry.
4. **Commit and resume by step.** Use the database’s committed version, cross-checking applicable migration records and required structures. Allow legacy baselines and directly initialized databases. External records locate the operation and backup. Record the target step, start time, last committed version, last progress, error category and retry eligibility. Advance completed counts after commit. Recheck the last commit on reentry. Logs alone cannot justify skipping a step.
5. **Verify before serving.** Validate target version, required structures, foreign keys and key business invariants. Confirm identity, lease and readiness. Restore authorized snapshots, events and receipt reads first, then writes and scheduling. Identify every stage capable of new business writes. Let clients recover conversations on demand from a trusted snapshot without waiting for every model and history item.
6. **Shorten blocking work.** Keep permissions, command uniqueness and essential transformations transactional. Move rebuildable search indexes, history backfills and cleanup into small idempotent batches with checkpoints. Bound duration, lock occupancy and disk growth. Yield to interactive work under load. Show coverage or reduced results at the affected feature so a partial index cannot look like an empty dataset.

### Failure decisions

| Cut point or evidence | Next step | Guidance in details |
| --- | --- | --- |
| Damaged build, missing chain, database too old or newer than the build | Reject before mutation and preserve the database. Require proven compatibility before starting an older build | Obtain a compatible version or supported migration help |
| Low space, failed backup or database in use | Stop before changes. Distinguish volume, permissions, lease and temporary files. Limit retries to transient contention | Explain the shortfall or owner and recheck after correction |
| Exit during backup | Reject partial temporary files as recovery points. Verify and reuse complete snapshots. Check ownership before cleanup | “Checking the previous backup” |
| Interrupted step, disk full or commit without a progress report | Let SQLite recover the transaction. Re-read version, ledger and structures. Skip committed steps and resolve the cause before retrying uncommitted work | Show the last successful step and next action. Pause automatic retries for deterministic failures |
| Migration completed, process exited before ready | Keep the new version. Revalidate and start a compatible build. Consider the previous build only with explicit support for the current schema | “Data updated. Restoring service.” |
| Startup fault after writes were enabled | Repair forward. Apply the same rule if new writes cannot be ruled out. Forbid automatic overwrite or downgrade | Explain the potential impact on recent data and offer diagnostics and manual recovery |
| Integrity failure, conflicting identity or inconsistent ledger | Isolate writes, retain the original database, WAL and backup and stop restart loops | “Data needs review” by the local operator |

**Long-running steps.** Track process liveness, actual progress and total elapsed time independently. Show “6 / 12 steps complete. Working on step 7.” only in expanded details. Step count does not predict elapsed time. Synchronous SQLite calls can block the event loop. A missed heartbeat alone cannot prove failure. Use an independent observer for phase duration and last commit. After a soft deadline, offer an in-place link to details only to someone still waiting. At the hard limit without progress, recheck process and lease, stop in a controlled way, preserve evidence and reconcile using the table above. A timeout cannot authorize a second writer.

**Manual restore is a last resort.** Require exclusive local operator control and suspended scheduling. Preserve a consistent copy of current data first. Verify the candidate, identity and compatibility in isolation. Show the restore point and subsequent writes at risk and require explicit confirmation before replacement. Make the swap recoverable across power loss and prevent mixing WAL files across generations. For a rewound timeline, change `dataEpoch` before reconnecting. Revalidate device grants, schedules, pending commands and external effects. Block automatic replay. Keep whole-database disaster recovery separate from content import and portable backup restore.

## Delivery and acceptance

### Independently shippable changes

| Order | Work | Release condition |
| --- | --- | --- |
| P0.1 | Reproduce stream loss, stale callbacks, duplicated probes and repeated errors in SDK and Workbench. Unify classification and notices per source | Unaffected requests complete during a single failure. Obsolete errors cannot overwrite recovery |
| P0.2 | Isolate slow probes, verify liveness and delivery and bound retries and contention across Host, adapters and Supervisor | Stop, approval and receipt checks work under load. A shared failure cannot produce widespread false sign-outs or empty catalogs |
| P0.3 | Teach every cleanup path to honor protected backups before adding preflight, upgrade records, step recovery and readiness checks | Reopen real databases at each cut point. Original backups remain readable. Confirmed writes and authorization boundaries survive |
| P0.4 | Separate foreground availability from background maintenance progress. Coordinate thread, startup and connection notices | No forced progress card during migration. Unrelated sources leave the current conversation alone. Progress remains available on request |
| P1.1 | Present the same state in startup, connection popover, conversations, settings and CLI. Refine wait, cancel, troubleshoot and continue actions | Reopening returns to the same operation. Users can recover without understanding processes, ports or migration versions |
| P1.2 | Split large rebuildable tasks based on measured cost and tune notice timing | Shorter write blocking, with interactive latency, memory and disk use within reviewed budgets |

Roll out incrementally with older clients in mind. Add optional progress fields so older clients can still read basic status. Verify new clients against old Hosts, old clients against new Hosts and handoff across Supervisor and Host versions. Halt rollout on corruption, unauthorized access, duplicated external effects or spreading failures. Disable the new behavior and pause automatic upgrades first. Check database compatibility before choosing a build for rollback.

### Required fault scenarios

| Injection | Required observation |
| --- | --- |
| Read history, select text and compose with an IME through backup, migration, verification, reconnection and completion. Cross display thresholds and switch windows | Expect 0 automatic overlays, banners, notifications, forced navigation or focus losses. Give immediate feedback on blocked sends. Never submit drafts on recovery |
| Run the same upgrade on cold start, with cached content and by manual restart. Complete normally, then inject a disk space failure | One neutral wait on cold start. Existing content stays readable. Manual operations remain traceable. Give 1 action for a blocker. A stale status cannot mask a new risk |
| Open 10 tabs on one source, cause 1 short stream loss, then disconnect for 30 seconds and repeatedly click retry | Only 1 recovery loop per client source. No global alert for a short drop. At most 1 primary notice for sustained failure. Polling does not multiply with tabs. Timers, subscriptions and requests return to baseline |
| Use A, B and C concurrently. Disconnect or reroute B, then deliver old events and errors out of order. Next take the device offline and back online | A and C remain readable and writable while reachable, without unrelated snapshot reloads. B applies only valid events. Loopback stays usable offline. Recovery avoids fetching every history at once |
| Slow down history indexing, large files and multiple model catalogs together and hang a probe | Events and critical actions stay usable. A single failure cannot trigger widespread logout, empty catalogs or unnecessary restart. Background work resumes with capacity |
| Fail an optional snapshot read, stall a subscriber and then fail a critical authorization check | Only the affected feature degrades at first. Reclaim the slow subscription independently while other users keep receiving events. Deny unauthorized reads and writes on failed verification |
| Change graphical login, sleep and wake, fail identity probes, start over SSH and lose the temporary launcher | Existing jobs remain undisturbed. New jobs use the verified session or show safe guidance. No orphan children or duplicate dispatch |
| Add work during an idle wait, time out a status read, expire confirmation, reopen after explicit stop and trigger repeated crashes | Reassess impact, avoid incorrect shutdown or takeover and preserve stop preference. Show a single next step when the restart budget runs out |
| Disconnect before commit, after commit before response, after native dispatch and after cancellation. Deliver late receipts | Match the same command, run and native reference. Avoid duplicates and overwriting new drafts. Honor approvals, recovery policy and cancellation |
| Open from the oldest supported, each intermediate and the current schema. Exercise nonempty WAL, cross-volume space failure, a shared backup directory, exits during backup and around step commits, crashes around readiness and repeated retries | Verify database, ledger, backup digest, permissions, history, drafts, receipts and event cursor. No competing writers, lost original backups or silent rollback |
| Inject newer schemas or damaged copies, rewind a timeline or revoke a device and connect an old client | Reject incompatible writes, retain provenance, contain old caches and grants and prevent old commands from resurfacing |
| Switch desktop and narrow layouts, long names, light and dark themes, screen reader, IME and pending attachments | Present a readable notice once, preserve input and layout and keep risks requiring confirmation visible |

Extend tests for [Supervisor resilience](../../../packages/host-service/src/resilience.test.ts), [migrations](../../../apps/host/src/storage/migrations.test.ts), [auto-resume](../../../apps/host/src/auto-resume.test.ts), [remote connections](../../../packages/client/src/remote-host.test.ts) and the [local card](../../../packages/workbench-ui/src/settings/host/LocalHostCard.test.tsx). Follow the [verification guide](../engineering/verification.md) in isolation for real storage and process cut points, Desktop, Mobile, multiple Hosts and Relay. Inspect actual rendered UI. Real Agent acceptance requires a verifiable completed turn. This matrix is the acceptance plan for future implementation.

### Measuring stability

- **Measure per source.** Track unexpected disconnects per hour, time to first use, time unable to send, p50 and p95 recovery, healthy-source request latency, probes and primary notices per incident. Segment by local, direct, Relay, cold start, weak network and upgrade. Account for deliberate disconnects, device offline periods and sleep separately.
- **Count interruptions.** Per maintenance operation, count automatic overlays, notices, repeated screen reader announcements, focus losses and layout jumps. Track draft retention, time to first readable content and time until sending resumes. Target 0 unsolicited interruptions during healthy recovery. Count deliberate inspection and necessary risk decisions separately.
- **Verify actual usability.** Measure recovery from the first confirmed disruption through verified identity, permissions, visible data and availability of authorized actions. Track migration blocking time, unresolved receipt age, continuation outcomes, backup space and stalls separately. Compare identical data, load and failure scripts before and after. Fewer notices must not mask longer outages.
- **Protect privacy.** Limit local diagnostics to phases, durations, error categories, counts and short-lived correlation IDs. Preview redacted exports and exclude message content, secrets, full paths, accounts, private addresses and raw logs. Show only authorized summaries across devices.

## Future options

### Where a stable endpoint would live

Evaluate this layer only if measurements after the preceding changes still identify process replacement disconnects, missing remote upgrade visibility or interrupted long tasks as major costs. Extend `packages/host-service` per product home on its own machine, independently of Desktop and the business Host. Each client still manages sources separately through `HostDirectory` in `@ramulus/client`. There is no global intermediary machine.

```text
Workbench / CLI
  └─ HostDirectory
       ├─ A · loopback → A’s stable endpoint → Host A → database A
       └─ B · direct or Relay → B’s stable endpoint → Host B → database B

Local operator → private control API → corresponding Supervisor
```

- **Separate management and access.** The stable endpoint owns the business listener and bounded handoff state. Keep the private control API local. Remote progress requires verifiable identity, current authorization and explicit read-only support. Fall back to connection status if verification is unavailable. The endpoint cannot modify the business database or cache snapshots across permissions.
- **Allow for interrupted handoff.** Limit warmup to write-free preparation. The old instance closes admission and drains. The new instance acquires the exclusive lease, migrates and verifies before publication. Explicitly reject new writes before acceptance during the gap. Check existing writes against their original receipts. A stable address cannot guarantee uninterrupted streams, tool calls or processes. Plan separate recovery for endpoint updates, crashes, capacity limits and older direct clients.
- **Evaluate long jobs independently.** If native process exit causes most interruptions, evaluate a separate runtime, authenticated local communication, exclusive control, event catch-up, cancellation and orphan cleanup. Promise reattachment only for executors with verifiable support. Assess offline dispatch separately for durability, cancellation, expiration, authorization and deduplication.

This layer adds resident resource cost, forwarding latency, signing and credential management, version compatibility work and another potential failure point. Compare under identical load. Consider rollout only if availability gains justify the cost while preserving data and access guarantees.

## Open questions

- Which display thresholds, probe budgets and background concurrency limits best protect interactive work on each platform?
- How should large databases set retention, space budgets and long-step deadlines, and how should users handle low space safely?
- Should the current automatic recovery default change for native tasks with possible external effects? Which situations require renewed confirmation?
- Is read-only remote maintenance progress necessary? If so, how can it respect revocation, expiration and older clients while the business Host is unreachable?
