# Ramulus performance and experience audit

[简体中文](../../zh-CN/engineering/performance-audit.md) · [Engineering](../index.md) · [Verification](verification.md)

**Implemented changes**　Confirmation consumes only the matching draft revision. Older responses cannot roll back the current projection. Short searches first select visible sessions. The Workbench retains its view during reconnect and manages long conversations as reloadable windows. The observations below distinguish page measurements, database runs and controlled experiments.

## Fourth review · 2026-12-12

### Reading tool output and diffs

The [thread](../../../packages/workbench-ui/src/workbench/Thread.tsx) now releases a detail reader on collapse, tab hide, item change or unmount. An open row requests missing detail again when it becomes visible. The [Host directory](../../../packages/client/src/host-directory.ts) passes real request failures back to the row for inline retry. An intentional cancellation stays quiet.

The [client store](../../../packages/client/src/store.ts) shares each active read within one Host and authorization context. Tool detail uses the Agent and item IDs. Deferred snapshot slices use one request per store. Cancelling one waiter leaves the others running. The last departure cancels the transport. A late response cannot replace a newer streamed result. If the new result is another compact preview, the readers share at most one extra fetch.

The [resource cache](../../../packages/client/src/resource-cache.ts) supports a zero-entry limit for those reads. Only the projection keeps the completed data. A refresh failure backs off with its own cache entry, so eviction or replacement also releases the cooldown. A hard invalidation or clear cancels matching superseded requests, including requests still serving their original callers. A soft invalidation allows those callers to finish without repopulating the cache.

### Direct navigation to Settings

In two cold component runs, Settings opened but the query timed out waiting for the first-Host heading. Previously, the shell had to load before the requested page and its styles could start. [Opening a named destination](../../../packages/workbench-ui/src/shell/api.ts) now starts that work on the same click. The default phone menu skips the General page preload. The mobile test checks that the Host page import starts at dispatch and still requires the actual first-Host heading after dynamic imports settle. This checks scheduling and completion. It supplies no browser timing estimate.

### Controlled comparison

A local HTTP Host used SQLite, a controlled Agent adapter, 120 Agent records and one 450-turn thread. The last tool had a compact preview. The baseline used the client source saved immediately before this pass. Both clients accessed the same Host sequentially. The tool endpoint delayed its response by 4.2 s. The two readers left at about 110 and 180 ms after the request started.

| Observation | Before | After |
| --- | ---: | ---: |
| Deferred snapshot GETs for eight concurrent callers with separate signals | 8 | 1 |
| Time from starting the tool read until both readers settled | 4,209 ms | 188 ms |
| Decoded detail bytes received before reopening | 7,095 | 0 |
| Additional detail GETs on reopen | 0 | 1 |

The server saw the cancellation. Reopening returned the final line in both runs. The tradeoff is an extra GET when reopening an interrupted read. These are controlled cancellation times. They exclude rendering, ordinary network latency distributions and provider execution. Decoded body bytes exclude headers and transport overhead.

### Suspending and recovering a store

A delayed event iterator could clear a newer stream's focus or cancel its prefetch. Stream cleanup and completion now check ownership. Suspending also resets interrupted Agent and Companion paging and workspace refresh flags. Incomplete foreground conversations remain eligible for revalidation on return. The store keeps the last usable content.

In a separate run, 1,000 suspend/resume cycles alternated the focused Agent. All 1,000 focus writes succeeded. The server observed 1,001 stream opens including startup, one active stream after each recovery, one snapshot and one conversation read. A forced disconnect reused the cursor. Closing and recreating the Host with the same SQLite database preserved the Host ID and returned the final tool line after a second snapshot. Active streams fell to zero after disposal.

With two explicit garbage collections per sample, the combined Node Host and client heap measured 80.1 MiB at startup, 84.1 MiB after 200 cycles, 86.3 MiB after 800 and 86.3 MiB after 1,000. These samples support a narrower claim about released requests and connections. They cannot establish lower application memory or rule out long-term growth. Measure the renderer heap separately after idle collection and repeated large-detail reads.

The final production Web build `91838f13fe6f73aa063c` includes the Settings change. Its seven entry files total 925,733 bytes at gzip level 6. Component checks cover hide/show, collapse, unmount, retry and direct navigation. Browser capture was blocked during this pass. Visual stability across sizes and themes, native shells and live providers remain unverified for these changes.

## Third review · 2026-12-12

### Reading on a phone during an outage

In the previous phone capture, the connection pill covered a line of text. The [conversation header](../../../packages/workbench-ui/src/shell/MobileShell.tsx) now places the connection action beside Back and shows a sustained outage on the second line of the title. Tap the connection control to recover or the title to switch tabs. Uncached conversations keep their loading guidance and Retry action. Other mobile pages and desktop headers retain their existing connection controls.

The isolated production H5 build used a real Host and SQLite, 120 Agents and a 450-turn conversation. We dropped connections at the test server and restored them. The first offline queue button moved the composer up by 2 px. Matching its height to Send yielded the following CSS pixel positions at 390 × 844. All three readings in each row were identical while online, reconnecting and recovered.

| Input state | Last user message top | Composer top | Scroll position |
| --- | ---: | ---: | ---: |
| Empty, collapsed | 387 | 780 | 9371 |
| Chinese draft | 352 | 745 | 9406 |
| Executor check pending, English | 329 | 721.73 | 9134 |

The draft survived a reload. Opening an uncached conversation showed guidance and Retry below the header, followed by the correct empty state after reconnection. Screenshot checks covered both themes, a 320 px phone, 844 × 390 landscape and the 719 / 720 px transition. The floating header still overlaps the very top of the scroll area. These desktop browser viewports and a controlled executor leave native keyboards and cellular networks untested.

### Repeat opens and older messages

Reopening one idle conversation five times from the [phone list](../../../packages/workbench-ui/src/shell/MobileShell.tsx) reduced additional conversation GETs from five to zero. The previous requests returned 154 B each. Reuse requires stream activity in the last 30 seconds, a verified tail matching the local Host projection cursor, and no errors, outstanding synchronization or running turns. Restored caches, cursor advances, running Agents and explicit refreshes still trigger reads.

Polling each frame for the title and last message yielded a median of 24 → 29 ms from click to readable content. One warm reload per build recorded first contentful paint at 472 → 644 ms. The builds included other concurrent changes and machine load varied. This sample establishes fewer requests only. Follow up with interleaved runs on the same build, device and network, separating script execution, layout and paint.

The final build made one initial read and one prefetch. Clicking to load 40 older turns left the conversation request count at two while scroll height grew from 10,484 to 23,536 px. Manual paging remains disabled offline. In a separate trial after more than 30 seconds, paging after reconnection returned 304 and reused the validated response.

A check waiting for the last message timed out on return to a history page. A repeat test switched conversations offline and returned after reconnection. User messages 421 and 422 stayed at 118 and 491 px from the top even as the virtual list adjusted the scroll offset by 103 px. Regression checks should track visible messages and screen coordinates, requiring the last message only when the reader started at the bottom.

### Releasing prefetched history

The [client](../../../packages/client/src/store.ts) previously checked expiry only on the next access to the same conversation. Completed requests across conversations could keep their responses indefinitely. Each Host now retains at most two speculative history pages, including queued and in-flight reads. The 30-second timer starts at scheduling. A third page replaces the oldest. Explicit paging takes over the matching request, protecting it from speculative eviction and expiry. Stream loss clears unfinished prefetches and hover placeholders. Completed pages remain until expiry. A constrained network or metered Relay skips prefetch while keeping manual reads available.

| Additional retained client heap | Before | This pass |
| --- | ---: | ---: |
| After sequential prefetches across 12 conversations | 6,343,712 B | 1,123,880 B |
| After waiting 30.8 seconds | 6,358,728 B | 88,136 B |

One independent Node 24 process per version used the real store with a simulated HostClient and stream and IndexedDB disabled. Each page contained 524,288 ASCII characters. Waiting for each response ensured both versions completed 12 requests. Measurements followed explicit garbage collection and subtracted the baseline after loading the conversation tails. This single comparison measures store retention only. It excludes the separate HostClient ETag cache, limited to 128 entries and an estimated 16 MiB. Cycling through three or more conversations may cause additional reads. A page count cannot constrain one unusually large item. Whole-system resident memory, GPU use and cellular traffic require separate measurements.

## Second review · 2026-12-12

**This pass focuses on opening and recovering conversations.** Earlier observations included a return to pairing after reload, a full snapshot fetch after a 304 and higher CPU cost in a single pane when the entire Agent array changed. The experiments below reproduce paths that can explain these symptoms. They do not establish a single cause for every earlier incident. The first review remains below as a historical baseline.

### Opening and recovering conversations

| Scenario | Change | Verification |
| --- | --- | --- |
| Two local Hosts in one browser | The [session cookie](../../../apps/host/src/auth.ts) name follows the Host ID and data epoch. Migration accepts only valid sessions present at the first upgraded start and preserves their remaining lifetime. | With separate ports and SQLite databases sharing one cookie jar, B → A → B snapshot reads changed from 200 / 401 / 200 to 200 / 200 / 200. After restart and logout from A, A returned 401 and B returned 200. One browser separately switched between the ports and showed the correct turn 450 on each. |
| Reopening a read conversation offline | After releasing the network slot, the [client](../../../packages/client/src/store.ts) allows a late local body to fill the original empty view while the conversation, grant and snapshot still match. | With a 90 ms cache read, the view previously remained loading after the 32 ms deadline. It now hydrates. Replacement, purge, wrong Agent or grant, a new pairing, stop and disposal all reject the old result. |
| Opening an uncached conversation offline | The [conversation view](../../../packages/workbench-ui/src/workbench/Conversation.tsx) waits 150 ms before explaining that messages will load on reconnect. Retry stays available. Read failures and revoked access keep distinct error states. | Phone-sized inspection found an overlap between the connection control and the retry panel. Only the recovery panel reserves extra space so network changes leave the loaded thread in place. |
| Switching refresh targets or closing a panel | The [reload button](../../../packages/workbench-ui/src/ui/ReloadButton.tsx) is independent of the file preview controls. Switching targets, reloading or unmounting settles the previous animation. | Three interrupted animation tests that previously failed to settle now pass. |

The cookie names prevent overwrites. Browsers still send cookies to other ports on the same hostname. Use distinct hostnames for different trust boundaries. A separate production H5 run paired, typed a draft, restarted the Host, reloaded and verified the draft without sending a message.

### Snapshot requests and local storage

The [boot script](../../../apps/web/src/early-preload.js) overlaps the request with IndexedDB. Validators must match the pairing scope and query. The SDK publishes hints only after a confirmed cache write. A complete 200 can proceed immediately. A 304 requires a matching body and can wait until 120 ms from the start of the cache read. The ordinary budget remains 60 ms. Missing or untrusted data triggers a full fetch.

| Controlled condition | Before | This pass | Snapshot requests |
| --- | ---: | ---: | ---: |
| 90 ms cache, immediate 304 | 125 ms | 92 ms | 2 → 1 |
| 90 ms cache, 304 at 110 ms | 175 ms | 113 ms | 2 → 1 |
| 90 ms cache, immediate 200 without a validator | 62 ms | 2 ms | 1 → 1 |
| 5 ms cache, 304 at 15 ms | 16 ms | 17 ms | 1 → 1 |
| Evicted record | 73 ms | 75 ms | 2 → 2 |
| 500 ms cache stall, immediate 304 | 124 ms | 186 ms | 2 → 2 |

Each value is the median of five runs from SDK startup to a simulated stream opening. The cache and network were simulated with a 152,027-byte snapshot and a 60 ms fallback fetch. The slowest case shows the cost of waiting about 60 ms longer. Count timeouts, missing bodies, validator mismatches and authorization changes separately before tuning by device. Never accept a mismatched body to save a request.

### Production H5 and rendering

The [build manifest](../../../apps/web/vite.config.ts) gives each page an exact build marker. The [service worker](../../../apps/web/public/sw.js) installs entry and offline dependencies in batches of six, reuses matching hashed assets and preserves the working version on failure. [Workbench preloading](../../../packages/workbench-ui/src/workbench/model/file-preload.ts) waits at least 600 ms before scheduling each idle step. File previews wait for the Files panel. Diffs and grammars load on intent. Idle work pauses on hidden pages and skips data saver.

Fresh browser sessions on macOS ARM64 compared production builds `872314a581a4ac340b51` and `caf32d2daf593a7700ca`. Each used an English 1440 × 900 viewport, real loopback HTTP and SQLite, a controlled executor, 120 synthetic Agents and 450 turns. After pairing, skip the tour and wait six seconds after the last turn appears. Count distinct `/assets/` paths observed by the server.

| Measurement | Previous pass | This pass |
| --- | ---: | ---: |
| Distinct assets requested on first visit | 108 | 83 |
| Corresponding files in bytes | 7,352,554 | 6,440,103 |
| Corresponding files compressed individually at gzip level 6 in bytes | 2,036,162 | 1,727,913 |
| Union of entry and offline dependencies in gzip bytes | 1,114,631 | 1,113,641 |
| Shared idle warmup list in gzip bytes | 121,584 | 155,187 |
| Warm reloads restoring the last turn | 20/20 | 20/20 |
| Warm reloads making one snapshot request | 16/20 | 20/20 |
| Median warm first contentful paint | 178 ms | 86 ms |

The first visit requested 25 fewer assets, a reduction of about 23%. Compressed file sizes are estimates. Caching, protocol and encoding affect actual traffic. Entry size grew by 2,777 gzip bytes. The warmup list grew from 2 to 11 modules to cover static dependencies of the editor and new Agent view. These lists can overlap and should not be added. Intermediate builds still fetched a second snapshot in up to 2/20 runs, with warm median first contentful paint varying from 100 to 222 ms. Sequential small samples under varying load limit timing comparisons. First paint also precedes readable content. These data cannot establish a twofold improvement in end-to-end latency.

At 390 × 844 the Chinese production page reopened turn 450 offline. After typing a draft, reloading offline and switching to an uncached conversation, restarting the Host on the same database automatically fetched the empty conversation. The original draft survived. At 320 × 640, 390 × 844 and 844 × 390 in dark mode, the connection control and retry panel had 18 CSS pixels of clearance. The floating control can still cover part of an older message as it scrolls under the header. Inspection also covered light desktop layouts and both themes on tablets. These browser checks used a fine pointer. Touchscreens, standalone PWA, native apps and public networks need separate verification.

[Conversation relations](../../../packages/workbench-ui/src/workbench/model/conversation-relations.ts) reuse positions across panes with a weak reference to the prior array. The selector reads these positions in the new snapshot and reuses existing lists when the displayed fields match. The following CPU medians cover five independent processes with 3,000 Agents and 800 assignments. Random changes passed 9,092 equivalence and reference checks.

| Change | One pane | Two panes | Four panes |
| --- | ---: | ---: | ---: |
| Replace the Agent array only, ms | 0.478 → 0.026 | 0.602 → 0.023 | 0.455 → 0.021 |
| Rebuild both sets of objects including data creation, ms | 0.915 → 0.260 | 0.862 → 0.262 | 0.806 → 0.225 |

Repeated complete reversals increased four-pane time from 0.379 ms to 0.400 ms. The first shuffle in a single pane still requires recomputation. These results measure local CPU work.

**Local memory measurement.** With the same data size, four panes’ relationship selectors and indexes retained a median of 3,402 additional heap bytes per snapshot, down from 368,092. The previous version indexed all IDs and assignments per live snapshot. The new version stores selected positions. Five pairs of independent Node 24 processes alternated run order with explicit garbage collection enabled. Each process warmed up 16 times, created 32 snapshots with distinct arrays sharing row objects, then attached four selectors per snapshot. Both measurements ran garbage collection twice across event loop turns. Divide the heap delta by 32. This excludes the input data, browser and DOM. This pass did not produce comparable whole-system RSS, peak GPU or long-run memory figures. The earlier long-conversation heap measurement remains separate.

## Implementation review · 2026-12-12

| Area | User experience | Implementation and verification |
| --- | --- | --- |
| A1 · Send | Editing can continue while a previous send awaits confirmation | The [command handler](../../../apps/host/src/application/commands.ts) matches the authorized target and revision. The offline queue retains the original revision. SQLite and HTTP tests cover rejection, replay, revocation, reopening and late acknowledgement. |
| A2, B1 · Updates | Previously loaded workspaces remain visible while reconnecting. Older snapshots cannot erase new notifications. | The [client](../../../packages/client/src/store.ts) checks authority, instance, generation and event sequence. Late cache results can fill an empty view. A superseded deferred read gets one coalesced retry. An identity exchange isolates old projections and streams. |
| B2, B3 · Interaction | A click promotes a prefetch. Brief stream interruptions preserve the page. | Local tree and conversation reads get 60 / 32 ms before network work starts. Up to two speculative reads run. Backoff resets on an event, heartbeat or 200 ms stable connection. The directory starts three Hosts per group and can release a slot after 6.5 seconds. |
| C1, C2 · History | Short terms find visible sessions and paging resumes on return | The [query](../../../apps/host/src/application/history/service.ts) filters visible sessions first, then orders by time and row ID and reads 1,500 + 1 rows. With 1,500 newer messages in B, both a device limited to A and an operator selecting A recovered one match from zero for each of `卡` and `卡顿`. Each combination ran 12 times after warmup. Results indicate when the visible scan reaches its limit. |
| C3, C4 · Rendering | Less repeated computation for sidebar moves, splits and long drafts | One pass over sibling workspaces, shared indexes for immutable snapshots and serialization reuse for unchanged editor paragraphs. Component tests cover IME composition, selection release and streaming. |
| D1, D3 · Host | Secondary reads and replay avoid large batches | The [server](../../../apps/host/src/server.ts) fetches the Agents needed for visibility checks. Snapshot, deferred and model entries share 16 MiB / 16 slots including compressed bodies. SSE subscribes before fixing its replay boundary. Reads stop at 500 events or 512 KiB, keeping the last event whole. Failed checkpoints retry the latest active value and interrupted sends page backwards. |
| D2 · History memory | Both ends can reload. Reading position, selection and pending actions take priority. | Each paged conversation targets about 80% of its estimated 8 MiB soft budget during eviction. Offline views, anchors, streamed output and selection can exceed it. A separate persisted tail retains the latest messages. |
| E1 · Attachments | Batch order is stable and cancelled files stay removed | Original files persist before waiting. Up to four transfers run. Compact clients and images over six megapixels or with unknown dimensions decode alone. After cancelling one queued and one active file out of seven, closing and reopening recovered 5/5 instead of 0/5. |
| E2, E3 · Background work and input | Hidden previews do less work. The first remote action waits for control of its target. | PDF offscreen bitmaps share 96 MiB per window and 18 pages per document. Hiding a tab pauses search and render scheduling. Media detaches after 30 seconds paused and Office cancels hidden work. Terminal cursors follow parser acknowledgements and backlog suspends reads. Browser input queues belong to one connection and release late leases on a switch. |

### Reading the measurements

| Measurement | Baseline | Updated | Scope |
| --- | ---: | ---: | --- |
| Post-GC heap growth after paging one conversation back 100 times | 17,678,216 B | 4,089,104 B | Median of three paired runs on one machine, down 76.9%. 4 KiB text per turn, IndexedDB off. Resident turns fell from 4,030 to 801. |
| Snapshot requests / tree writes across four healthy loopback resumes | 5 / 5 | 1 / 1 | Controlled SDK including first load. |
| 5,000 Agents and a 158 B deferred response | 5,000 rows, 25.24 ms | 0 rows, 1.49 ms | Local operator without related reports. Real SQLite, median process CPU over seven runs each under differing loads. |
| Move eligibility for 512 sibling workspaces | 67.795 ms | 0.067 ms | Function CPU median. The page also pays for layout and paint. |
| Serializing 501 editor paragraphs | 0.252 ms | 0.164 ms | 500 unchanged paragraphs with output equality checked. |

Index reuse has a cost. With 3,000 Agents and 800 assignments, repeated reads on one snapshot took under 0.001 ms. Replacing the entire Agent array every time raised work from 0.31 to 0.50 ms for one pane and from 0.37 to 0.73 ms for two. Four panes improved from 0.72 to 0.39 ms. Future sampling should record snapshot churn and visible pane count together.

### Page and transport verification

- Production build `f1ab9fb73bcc1ff78135` reduced the startup manifest from eight files and 1,088,903 gzip bytes to seven and 920,274 bytes (−15.5%). Offline installation adds 29 dependencies and 193,091 bytes for 1,113,365 bytes combined. The observed first pairing page went from 79 to 106 static resources. Initial parsing is lighter while offline install bytes and request count still need attention. Main CSS grew slightly. Shared conversation and mobile styles remain together.
- In that build at 1440 × 900 in English, pairing, snapshot and events each returned 200 in order. First contentful paint was 192 ms on pairing and 60 ms on controlled reload, observed for about 4.7 / 4.6 seconds. The history dialog appeared after 25 ms and showed its empty result after 33 ms. Reopening took 10 / 13 ms. Both opens together issued one history request. No layout shifts were recorded. These single samples cannot establish P95 or device response time.
- Isolated development H5 retained the workspace on offline refresh and reconnect. At 390 × 844 an unsent draft survived an isolated Host restart. Light and dark samples covered 1440 × 900, 1180 × 820, 1024 × 640, 860 × 640, 820 × 1180 and 390 × 844. Landscape runs used a desktop pointer. Native keyboards and coarse-pointer standalone PWA remain untested.
- During restarts of the peer and local Relay in a two-Host topology, the peer selected LAN. A separate Relay-only invitation verified SDK streaming, two deferred sequence headers and revocation. The connection became unauthorized and the workspace count dropped from two to zero.
- Production H5 also restored a conversation and loaded earlier turns from a real Host with 120 synthetic Agents and 450 turns. The executor was controlled. One warm boot fetched a body after a conditional 304. A missing body must allow a refetch. Further profiling should distinguish storage delay from actual eviction. First-open device photo galleries, endurance, GPU, process RSS, live models and public weak networks remain unverified.

### Final production build check

Build `872314a581a4ac340b51` had seven startup files at 920,971 gzip bytes, down 15.4% from the original audit. Another 30 offline dependencies added 193,660 bytes for a combined 1,114,631 bytes. These figures sum individually gzipped manifest files. Negotiated compression and caches affect actual traffic.

- A plain unpaired launch checks for an existing session. The [client](../../../packages/client/src/host-client.ts) now handles the prefetched authorization failure directly, reducing two snapshot 401s to one. With a pairing code, pairing completed first, followed by 200 responses for snapshot, events and conversation.
- An earlier run unexpectedly returned to pairing during repeated reloads. The cause remains unknown. Two consecutive reloads with the same data volume both restored turn 450. One snapshot 304 triggered a body request and the other reused the cache. Follow-up measurements should distinguish slow reads, misses and identity changes. Never reuse another identity's body for a 304.
- The [composer](../../../packages/workbench-ui/src/workbench/Composer.tsx) waits 150 ms before showing neutral executor progress and retains error and recovery controls for actual failures. The sample disabled automatic executor probes, so the screenshot covers waiting only. Component tests cover short waits and real failures separately.

Sections 1–8 preserve the original reproductions, risks and proposed budgets. The source was `5340737` plus concurrent working tree changes. Original line numbers identify the sampled code. The review above records subsequent implementation.

## 1. Priorities and evidence

| Order | User impact | Owner | Exit criterion |
| --- | --- | --- | --- |
| P0 · A | Next draft disappears or lists roll back | Host commands and continuity, Client projections | Replays have no new effects. Stale replies cannot overwrite newer data or cross access boundaries. |
| P1 · B | Startup flashes empty, foreground reconnects, clicks wait for prefetch | Client, platform shells, Workbench | Late cache is usable, sustained failures are visible, clicks promote a single request immediately. |
| P1 · C | Missing results, stuck paging, sidebar and conversation stalls | Host history, Workbench, Client | Results reflect scope, paging resumes, redundant walks disappear and reading anchors hold. |
| P1 · D | Startup, sync and long conversations slow with scale | Host snapshots and events, Client cache | Deferred slices skip unrelated Agents. Replay and cache have byte limits. |
| P2 · E | Images, documents, terminals and remote views compete with foreground work | Workbench, platforms and streams | Hidden views release costly resources. First restored frames and actions can be verified. |

**Evidence levels.** Measured findings exercise the identified code or an isolated page. Controlled probes use doubles, synthetic inputs or extracted logic and apply within those conditions. Static findings are code inferences with proposed tests. Targets are initial engineering budgets to calibrate per device. Priority reflects impact and recoverability. Production incidence is unknown.

The review covered Host, Client, rendering and platform entry points in parallel on macOS arm64 with Node 24.21.0. System load averages exceeded 100 during parts of sampling. Interpret correctness, rows, bytes and within-run CPU trends first. Individual delays describe only their test conditions. The remote Linux ARM64 connection timed out.

## 2. A · Send acknowledgement and sync order

### A1 · Late acknowledgements and drafts (resolved)

**Historical SQLite reproduction.** Two probes using real command handling and controlled runtime calls reproduced this behavior before the [retirement of cross-device drafts](../architecture/retire-draft-sync.md).

1. Save revision 1, send `agent.send(queue)` and receive `accepted`. A second device writes revision 2. Looking up the receipt preserves revision 2. Executing the identical principal, command ID and payload again leaves the total enqueue count at 1 and returns the same receipt, yet removes revision 2 and emits another `sent`.
2. Save revision 1 and delay the first `agent.send(steer)` acknowledgement. Write revision 2 while waiting. Release the acknowledgement. Exactly 1 `steer` call yields `saved(1) → saved(2) → sent(null)`. This path requires no replay.

The Host no longer tracks draft revisions or clears drafts during receipt handling. Regression tests cover command replay and newer local input during a delayed acknowledgement.

### A2 · Snapshots and deferred slices overwrite newer events

**Controlled, real `createHostStore` and simulated transport.** [Host directory](../../../packages/client/src/host-directory.ts) 737–756 also supplies `getProfile` locally. [Client store](../../../packages/client/src/store.ts) 3514–3515 and 3573–3585 branch on callback presence. Inspect commits at 4349–4357, 4465–4474, 1475–1484 and 6161–6186.

| Ordering | Observation | Required outcome |
| --- | --- | --- |
| Healthy loopback, simulate 5.5 s hidden, resume, deliver project at `seq=4` before snapshot at `seq=3` | With callback, 2 snapshots, sequence 4 → 3 and projects 1 → 0 while `live`. Without callback, 1 snapshot and project retained. | Preserve the project within the same identity and generation. Avoid a full refresh on healthy loopback. |
| Deliver notification `n1` while a LAN deferred slice is pending, then return an older empty slice | Sequence stays at 4. The notification disappears and hydration is marked complete. | Keep the notification or replay from a verified baseline before declaring hydration complete. |

Use the actual route for foreground policy. Capture Host ID, data epoch, access scope, query, request generation and base cursor. Check before applying a response and before writing cache. Carry a watermark or revision per slice. If relevant events arrived and ordering is unknown, discard and coalesce one refetch or replay in order from the baseline. Taking only `max(seq)` hides the second failure. Isolate old data and rebuild within the new scope on `410`, identity change or narrower access.

## 3. B · Startup, resume and click latency

### B1 · Retain trusted content and distinguish empty from unavailable

**Controlled.** `store.ts` 4592–4648 gives startup cache 60 ms and drops a later result. With a failing network, the same project cache returned in 5 ms or 120 ms. At 400 ms the first showed the project and the second was empty. Each run issued 1 cache read. The latter tried 4 snapshots with a probe reconnect delay of 100 ms. Keep the bound on network startup and continue listening for late cache. Apply only if identity, scope, generation and key match and no fresher state exists. Mark the copy offline and clear it on invalidation or revocation.

**Measured.** On isolated `accept:env` development H5 at 1440 × 900 in Simplified Chinese, Ramulus Browser captured DOM and network observations. The first sample showed 1 successful snapshot and 1 event stream. After offline fault injection and network events, 39 API responses returned 503, including 27 snapshots. The page contained both the original workspace and an unavailable notice. Clearing the fault yielded snapshot 304 and stream 200. Adding a workspace through the isolated CLI produced both workspaces in the page. The page context reset during sampling, so continuous frames, a per-loop retry rate and recovery time are unknown. This demonstrates one recoverable cached path.

**Static.** The startup skeleton in [Sidebar](../../../packages/workbench-ui/src/workbench/Sidebar.tsx) 392, 1046, 1181–1235 and the missing-workspace branch in [New Agent](../../../packages/workbench-ui/src/workbench/NewAgent.tsx) 581–625 need a shared decision. Drive the stage, sidebar, send action and status bar together to avoid independent errors.

| Condition | Proposed presentation and action |
| --- | --- |
| First connection, result unknown | Keep navigation and placeholder geometry. Delay transient loading feedback. Offer retry on timeout. |
| Valid cache, brief outage | Keep content, selection, focus and drafts. Avoid repeated toasts during grace. Show one status and retry for a sustained outage. |
| Host stopped intentionally | Show the stopped state and start action. Pause automatic retries. Retain permitted local views. |
| Access revoked or identity changed | Hide old scoped content immediately. Offer authorization or switching. |
| Authoritative result is empty | Offer workspace or first Agent creation. |
| Submitted send, outcome unknown | Show one pending item. Keep the original command ID and payload for reconciliation. Avoid a new automatic command while the external effect is unconfirmed. |

### B2 · Promote prefetch to interactive work

**Controlled.** Block a different conversation request, prefetch the target and click 20 ms later. The click reused the Promise but the first target GET started 1501 ms after the click. See `Sidebar.tsx` 761–766 and `shell/Stage.tsx` 2742–2752. `store.ts` 5125–5132 adjusts the silent flag while 5221–5230 still waits for idle using the captured `isPrefetch`. Lines 5184–5186 also wait for local reads on a memory miss.

Store scheduling priority on the shared request. Wake the waiter on click and reuse any running fetch. Bound the local read wait and apply A2 to network and late cache. Hover over 20 entries quickly and click the last. Verify 1 GET for the target, cancellable unrelated prefetch and no focus theft by old results.

### B3 · Separate availability, route choice and retry

- **Controlled.** [Transport](../../../packages/client/src/host-client.ts) 5085 signals open before usable data. `store.ts` 4673–4697 and 5091 reset backoff and 1200 ms grace. In 2.05 s, a stream ending immediately opened 14 times with 0 visible disconnect notices. Confirm recovery on valid data, heartbeat or a stable window. Accumulate failure time across brief connections, use exponential backoff with jitter and coalesce user retries.
- **Static.** Relay heartbeats in `apps/host/src/server.ts` 366 use 110 s, foreground checks use 125 s and read timeout uses 150 s. Generic rechecks in `store.ts` 1604, 3466–3477 and 6649–6655 act after 30 s idle. Periodic checks in `apps/mobile/src/main.ts` 2650–2699 and `apps/desktop/src/renderer/bootstrap.ts` 575–601 may run before a heartbeat and `host-directory.ts` 3373–3401 may involve other Hosts. Use route-specific heartbeat budgets. Validate a better route before switching. Preserve deliberate background suspension.
- **Static.** `host-directory.ts` 3414–3423, 8156–8167, 8244–8252 and `Composer.tsx` 710 cover multi-Host startup, resume and on-demand reads. Prioritize the current Host and visible workspace. Stagger and cap other work, deduplicated within access scope. Test 1 / 4 / 8 Hosts on wake, typing `/`, one Host failing and 10 minutes idle. Count probes, stream aborts, snapshots, bytes and energy proxies per Host.

## 4. C · Search, navigation, conversations and input

### C1 · Short searches miss visible conversations

**Measured with real SQLite and HistoryService.** Leave one message containing `卡顿了` in workspace A and add more recent messages in B. Query as a device scoped to A and as a local operator selecting A. Repeat each case 12 times after warmup. Both scopes showed the following results. No B content appeared.

| Operation | Conversations per query for `卡` and `卡顿` | Conversations for `卡顿了` |
| --- | --- | --- |
| 0 newer messages in B | 1 | 1 |
| 1499 in B | 1 | 1 |
| 1500 in B | 0 | 1 |
| Add 1 fresh match in A | 1 | 1 |

[History search](../../../apps/host/src/application/history/service.ts) 1462, 1501–1529 and 1728–1804 takes the latest 1500 global candidates for short queries before visibility filtering. [HistoryPage](../../../packages/workbench-ui/src/destinations/history/HistoryPage.tsx) 151–167 drops `truncated`. `HistoryList.tsx` 328–344 and `HistoryFilterBar.tsx` 447–454 give conflicting advice on shortening or lengthening a query.

Scope SQL to authorized workspaces, targets and filters first. Read bounded batches in stable order and retain the final access check. Compute truncation within visible data only. Show search coverage and offer continuation. Test revocation, tied timestamps, page overlap, mixed languages and no results. `application/history/indexer.ts` 939–1007 and 1058 already yield every 200 items. Measure the longest stall during reset and initial reads and indicate incomplete coverage during rebuild.

### C2 · Paging stalls on return to history

**Controlled extraction of the query effect and paging logic with stub hooks and API.** `HistoryPage.tsx` 76–78, 114–146, 207–246 and 280–285 clears `queryRunRef` on hide but retains a completed query key. The control issued `first → c2`. Resuming the same query issued only `first` while a cursor remained. Hiding mid-page left `loadingMore` true. Initial rejection surfaced 1 error with `effectiveLoading` still true. React presentation remains unverified.

Keep the committed query key, pages, cursor and scroll position together. Cancel transport on hide and finish loading by generation. Resume the cursor or refetch missing pages. Use at least 41 entries across desktop keep-alive, mobile unmount, paging in flight, initial error and filter changes. Verify retry, no duplicates and no permanent skeleton.

### C3 · Sidebar move checks grow roughly quadratically

**Controlled microbenchmark.** Outside search, `Sidebar.tsx` 1113–1119 computes `wsCanMove` by calling [nudgeWorkspaceFamily](../../../packages/workbench-ui/src/workbench/model/sidebar-order.ts) (142–172, 270–291) twice per workspace. Each rebuilds and flattens the hierarchy. The cost occurs on dependency invalidation. One flat project, direct function calls, 2 warmups, 11 samples, prototype normalized from batches of 50.

| Workspaces | Current median CPU, ms | Single-pass prototype median CPU, ms |
| --- | --- | --- |
| 32 | 1.184 | 0.00648 |
| 128 | 9.399 | 0.02478 |
| 512 | 143.861 | 0.07690 |

Track adjacent siblings per parent and build both move flags in one pass. Compute the resulting order when moving. Preserve existing memoization and deferred search. Prototype equivalence covers flat lists and a 10-node mixed tree only. Add randomized trees, orphans, collapse, pinned entries and drag ordering, then measure commits and frames in a real sidebar. The table measures function cost only.

### C4 · Bound work per streaming update and keystroke

All rows are static findings relative to `packages/workbench-ui/src`. Record the components involved in React commits, layout reads and paint before splitting subscriptions or moving work off thread.

| Path and existing behavior | Proposed experiment | Failure signal |
| --- | --- | --- |
| `host.tsx` 82–173 already layers subscriptions. `workbench/Conversation.tsx` 686–863, 1439–1472, 1964–1967 still traverses Agents, assignments and search text per visible pane | Share stable workspace and Agent indexes. Cache search by turn revision and cancel outdated queries. Compare 1 / 2 / 4 panes. | Unrelated panes repaint on each delta or a match navigates to stale text. |
| `workbench/Thread.tsx` 3836, 4228–4278 already virtualizes | Cross weights around 36 / 96, prepend pages, load images late, fold code and switch fonts. Record first visible item and offset. Auto-scroll only in follow mode. | Reading position drifts, selection disappears or manual scroll loses control. |
| `markdown.tsx` 2487–2602, 2777–2847 caches prefixes with 4 MiB. Envelopes and long code tails may revisit full text. | Count reparsed bytes. Update the open tail, retain stable keys and geometry for settled blocks. Fall back on invalid boundaries and verify equivalence at completion. | Code flickers, links or tools shift, or final text differs. |
| `workbench/ComposerEditor.tsx` 304–337, 968–983 and `Composer.tsx` 734–752, 2529–2535 serialize text and copy drafts. `state/draft-store.ts` 252–294 debounces 300 ms but writes the whole set synchronously. | Keep active edits local, mark dirty drafts and persist incrementally. Test Chinese IME, paste, undo, tab changes, `pagehide`, quota failure and A1 concurrency. | Caret jumps, composition ends early, writes fail silently or reopened drafts regress. |
| `destinations/plans-views.tsx` 265–303 filters all schedules per workspace | Group once on collection change. Read visible groups and verify time zones and order. | Changes reorder every group or expose another scope. |

## 5. D · Snapshots, events and memory

### D1 · A 158-byte deferred slice reads 5000 Agents

**Measured.** Use isolated `createHost`, SQLite, `createApp` and a controlled adapter. Generate idle, unarchived Agents via `Agent.parse`. Update one unread flag per round to invalidate cache and consume the local full-access response via `app.fetch`. Measure `snapshotAgents` output rows, uncompressed body and process CPU. Use 1 warmup and median of 7 rounds per size. TCP, actual user databases, browser parsing and paint are outside this sample.

| Unarchived | Compact, bytes / CPU ms | First response deferring heavy slices, bytes / CPU ms | Deferred, bytes / Agent rows / CPU ms | Immediate first-response 304, rows / CPU ms |
| --- | --- | --- | --- | --- |
| 100 | 41990 / 4.613 | 42012 / 4.070 | 158 / 100 / 2.455 | 0 / 0.512 |
| 1000 | 369592 / 14.875 | 369614 / 11.641 | 158 / 1000 / 7.100 | 0 / 0.538 |
| 5000 | 1841592 / 54.409 | 1841614 / 52.177 | 158 / 5000 / 25.240 | 0 / 0.731 |

Requests in order were `/api/snapshot?compact=1&archivedLimit=200`, `/api/snapshot?compact=1&deferHeavy=1&archivedLimit=30`, conditional validation of that first response with its ETag, and `/api/snapshot/deferred`. With no archived entries and empty deferred slices, the first response still includes all unarchived Agents. The extra 22 bytes are specific to this fixture. Measure real heavy slices separately.

**Controlled pairs.** At 5000 entries, alternate order, keep the unread value identical within each pair and write before each request to force a rebuild. Assert exactly 1 entry into `snapshotAgents` per request. Substitute an empty result for this step in the test process only. After 1 warmup pair, all 12 pairs returned identical 158-byte bodies. Median CPU fell **from 22.898 ms to 1.922 ms**, with median in-process elapsed time moving from 117.219 ms to 2.646 ms. Load amplified waiting. This estimates removable work. Empty results are unsafe as a general implementation.

[Host composition](../../../apps/host/src/host.ts) 2371–2396 builds core data even for `onlyDeferred`. [Repo](../../../apps/host/src/storage/repo.ts) 2474–2496 parses and sorts all unarchived JSON. The [HTTP handler](../../../apps/host/src/server.ts) 2707–2741 projects deferred fields after authorization. Implement in this order.

1. Query deferred slices in the same transaction. Start with full access. Supply minimal access indexes for restricted principals, preserving assignment ownership, report projection, sensitive field removal and slice fault isolation.
2. Cover full and selected-workspace devices, Agent permissions and fences, Companion roles and turns. Seed notifications, reports, runs, credentials and revocations. Compare authorized results field by field and verify event watermarks. Target 0 unrelated large Agent payloads parsed.
3. If the first response remains large, evaluate active-workspace summaries and bounded pages. Specify cross-workspace counts, search, order and incremental merging first. Unloaded objects must remain distinct from deletions. Preserve the 304 fast path only with a complete local baseline in the same scope.

### D2 · Measure long conversations and persistent cache separately

**Controlled.** Real Client store, `maxRamConversations=1`, IndexedDB disabled, one simulated conversation starting with 30 turns, 40 turns per page, 4 KiB ASCII per turn. Invoke GC with `node --expose-gc` at checkpoints and record `heapUsed` relative to initial load.

| Older pages | Resident turns | Text bytes | Post-GC heap delta, bytes |
| --- | --- | --- | --- |
| 0 | 30 | 122880 | 624 |
| 10 | 430 | 1761280 | 1974800 |
| 50 | 2030 | 8314880 | 8981904 |
| 100 | 4030 | 16506880 | 17670080 |

`store.ts` 5454–5491 rebuilds the window on paging, 3063–3090 caps conversation count and 2982–2992 clips the persisted tail. Virtualized DOM still leaves SDK data resident. Referenced content grew during paging. Leakage after close remains unproven.

- Store stable item IDs, cursors, byte estimates and recency per page. Protect visible and adjacent pages, streaming turns, selection, drafts and pending commands. Evict distant pages under a window budget while keeping height and refetch anchors. Offline without a recoverable copy, stop prefetch first and indicate missing pages.
- A separate probe with 4 resumes after initial load triggered 5 `putTree` calls with identical object and ETag. Deduplicate before serialization in `store.ts` 4513–4517 and [local cache](../../../packages/client/src/local-cache.ts) 1158–1194 by epoch, access, path, cursor and content version. Update freshness separately if needed. Only calls were counted. Measure actual transactions, bytes and quota errors in a browser.

### D3 · Bound Host peaks and preserve recovery

These are static findings. Host paths are relative to `apps/host/src`.

| Location | Risk and proposal | Stress test |
| --- | --- | --- |
| `server.ts` 302–304, 2416–2432, 2488–2506, 2751–2787 | Main cache totals 16 MiB. Deferred cache allows 16 entries up to 16 MiB apiece, theoretically 256 MiB of bodies plus compression. Account for raw and compressed buffers together, check retained backing buffers and coalesce same-encoding compression. | Request the same version across scopes concurrently. Track compression count, external memory peak and post-eviction recovery for gzip, Brotli and raw bodies. |
| `server.ts` 694–855, 6950–6965, 7243–7315 | Live queues cap at 256 frames / 2 MiB with 24 KiB write chunks. Replay first loads up to 500 rows. Subscribe and freeze the replay ceiling, cap reads by bytes too, then deduplicate into live delivery. | Throttle consumers with large events. Check nonlocal gaps of 400 / 401 for replay and 410 rebuild, memory and ordering under continuous writes. |
| `host.ts` 1981–2011, `application/agents/runtime.ts` 1060–1121, `workspace/directory.ts` 181–277 | Startup filters active entries after reading unarchived objects. Directory probes cache 512 entries but still read synchronously. Select required recovery rows by index first, batch others and defer slow volume probes. | Mix cold boot, slow volumes, missing directories, migration and active jobs. Verify readiness order, activity counts, missing recoveries and event-loop lag. |
| `application/agents/runtime.ts` 2135–2169, 2217–2271, 4253–4286, 5832–5847 | Retry may scan all turns and query attachments serially. A 1.5 s dirty flush needs review for re-marking on failure. Batch target turns and acknowledge writes by committed revision. | Inject failures around writes, reopen and compare final text, attachments, receipts and events. External effects must remain unique. |

The [supervisor](../../../packages/host-service/src/supervisor.ts) already probes and confirms IPC liveness. [WAL checkpoints](../../../apps/host/src/storage/wal-checkpoints.ts) run in the background. Correlate event-loop lag, heartbeats, snapshot builds, write transactions, WAL size and busy checkpoints. Inject slow SQL, slow storage, long readers, worker exit and process suspension separately. Distinguish intentional stops from failures and verify Host identity, receipts, workspaces and integrity after recovery. These samples cannot identify a unique cause for past local interruptions.

## 6. E · Attachments, previews, terminals and remote views

These are static findings and proposed checks relative to `packages/workbench-ui/src`. Use separate discard policies. Replace stale independent previews where safe. Preserve ordering of terminal bytes, differential frames, access changes and user input.

### E1 · Photo picker and batch uploads

- `workbench/Composer.tsx` 868–1065 starts asynchronous work per file. [Image processing](../../../packages/workbench-ui/src/workbench/rich/image-processor.ts) 280–402 has a local fast path. Mobile and remote paths can retain originals, bitmaps, resize canvases, thumbnails and hash buffers. A 12-megapixel RGBA buffer alone takes about 45.8 MiB.
- Reserve attachment slots immediately in selection order. Schedule by total pixels, encoding and upload separately. Start with 1 simultaneous mobile decode and 2 on desktop. Fence late results after cancel, switch or removal. Release bitmaps and object URLs promptly. Retry only failed items and reuse confirmed attachment IDs.
- In [file picker](../../../packages/workbench-ui/src/workbench/rich/pwa-file-picker.ts) 73–132, the 1200 ms focus cleanup applies only to the temporary camera input in standalone Apple touch PWAs. The photo library uses a separate branch. Missing photos on first open remain unexplained. On devices, test Safari, standalone PWA and the native shell separately. Record first and repeat opens, cancellation, focus return, `change` file count, HEIC conversion, previews and upload confirmations. With 1 / 5 / 20 mixed images, locate the first count mismatch.

### E2 · PDF, media and background tabs

[PDF preview](../../../packages/workbench-ui/src/workbench/preview/PdfPreview.tsx) 75–86, 133–147 and 1616–1654 caches up to 18 pages per document with a 12-megapixel render cap per page. If every page reaches that cap, `18 × 12,000,000 × 4` is about **824 MiB** of raw pixels. RSS was unmeasured and depends on dimensions, zoom, decoding and texture reuse. Test visibility at 525, 862, 915–974 and search across up to 600 pages together with keep-alive in `workbench/FileView.tsx` 1777–1812.

Budget canvas bytes across the window, favor visible pages and neighbors, cancel hidden search, parsing and optional renders, and save page, zoom, selection and a cheap placeholder. Check source and decoder release on media pause and cancellation of Office parsing. Open 3 large PDFs alongside video and Office, then zoom, switch and close repeatedly. Record canvas area, JS heap, process RSS, GPU and first restored frame separately. Check for blank frames and scroll jumps.

### E3 · Terminals and first remote input

| Entry | Risk and existing behavior | Proposal and acceptance |
| --- | --- | --- |
| [Terminal](../../../packages/workbench-ui/src/workbench/TerminalView.tsx) 683–715, 760–845 | Hidden tabs release WebGL but continue terminal writes. Acquiring an ID resets backoff and marks running before receiving the stream. | Reset backoff after a valid stream signal. Track pending bytes by write callbacks, throttle and resume from a confirmed cursor. Test quiet terminals, immediate drops, bursts, resume and exit codes. |
| [Remote browser](../../../packages/workbench-ui/src/workbench/browser/BrowserRemoteCanvas.tsx) `ensureLease`, `sendRawInput` | Lease acquisition can overlap first input and stale replies can outlive a session. | Bind acquisition to the session generation, coalesce requests and release late leases. Show pending or denied control based on authority. Never replay old input on a new target. Test first tap, drag, denial and target switches. |
| [Computer canvas](../../../packages/workbench-ui/src/computer/ComputerCanvas.tsx) `pushFrame` and `computer/ComputerStageView.tsx` `clearPresentation` | Recheck found a limit of 2 concurrent image decodes plus 1 pending candidate, sequence checks and geometry epochs. Brief interruptions keep the last frame. | Combine slow decode with fast input. Measure frame age, region and base ordering, keyframe waits and first restored frame. Reduce hidden retention. Clear frames, thumbnails and input state immediately on revocation or target change. |

## 7. Web startup cost

**Measured production build `553e3ade3f19b82a9bf0`.** Run the Vite build corresponding to `pnpm --filter @ramulus/web build` in an isolated copy. Read the generated `sw.js` manifest, deduplicate paths and sum files individually compressed with gzip level 6. Rows overlap. Account separately for HTML, icons, API data, cache hits and actual encoding negotiation.

| Set | Files | Raw bytes | gzip bytes |
| --- | --- | --- | --- |
| Startup manifest `entry` | 8 | 4186466 | 1088903 |
| Main JS within entry | 1 | 2574923 | 749428 |
| Main CSS within entry | 1 | 990163 | 148499 |
| Simplified Chinese catalog | 1 | 591685 | 192174 |
| Idle warmup of `ComposerEditor` and `NewAgent` | 2 | 391637 | 121262 |
| Union of startup, Simplified Chinese and shared warmup | 11 | 5169788 | 1402339 |
| All generated `assets` | 639 | 32743675 | 11154934 |

[Build configuration](../../../apps/web/vite.config.ts) 36–93 already preloads main modules, the active catalog and eligible same-origin snapshots. The [service worker](../../../apps/web/public/sw.js) caches entry dependencies during installation and handles idle warmup separately. [Chunk rules](../../../packages/workbench-ui/src/vite-perf-plugin.ts) already separate some shared dependencies and catalogs. Run these experiments in order.

1. Record execution and style coverage for an empty Workbench, restored long thread, deep link and offline launch. Identify unused independent features in main JS and verify the first-use waterfall after splitting. The build warns of both static and dynamic imports of `NativeSyncModal`. Locate its parent chunk before attributing entry savings.
2. The [style entry](../../../packages/workbench-ui/src/styles/index.css) already defers some pages. Test extracting large tool details, infrequent rich text and offscreen rules. Preserve base dimensions, initial font fallback, mobile cascade and anchors. Prefetch imminent styles per view to prevent first-use flicker.
3. Track early fetch, SDK adoption and actual request count per snapshot path. Retain identity and access checks. Test an ETag with evicted body, language switch, data saving, offline refresh and version changes. Preserve drafts and the current page on lazy-load failure and avoid reload loops.

### 7.1 · Production H5 pairing and reload

**Measured.** Isolated `accept:env --mode prod-h5` with Ramulus Browser headless CDP, English at 1440 × 900 and a seeded workspace without conversations. The initial Host wait timed out after 25 s. Startup succeeded after changing only the isolated harness limits to 95 s for Host and 60 s for the inner CLI. Web sources came from an isolated copy and shared packages from the tree during build. Each row is 1 observation.

| Path | First contentful paint, ms | Recorded static resources / transfer bytes | Long tasks / longest ms | Snapshot status |
| --- | --- | --- | --- | --- |
| First pairing to onboarding | 1060 | 79 / 1595735 | 3 / 260 | 401 → 200 |
| Reload to Workbench after skipping onboarding | 256 | 44 / 0 | 4 / 183 | 200 |

Read performance buffers 12826 ms and 10907 ms after navigation. For static resources under `/assets/`, sum `transferSize` only. On reload the service worker controlled the page and static `decodedBodySize` totaled 6230558 bytes. A transfer count of 0 bytes can still involve parsing and execution. The landing views differ. FCP does not establish workspace readiness and the ratio cannot estimate a speedup.

Network order was `snapshot 401 → pair 200 → snapshot 200 → events 200`. The build preloader excludes pairing routes, but `startWebWorkbench` in the [Web entry](../../../apps/web/src/main.tsx) calls `store.start()` before mount. [Workbench](../../../packages/workbench-ui/src/Workbench.tsx) starts exchange later in `PairRoute`. Exchange a valid pairing code first, then start authorized sync once. Keep invalid codes on manual pairing. Verify new pairing, an existing session, invalid code, revocation and refresh without exposing old scoped cache. The network 401 does not establish a visible error.

### 7.2 · Two waits when opening history

**Measured.** Click history, close it and reopen in the same workspace. Measure DOM mutations and resource timings relative to click capture. Each open issued 1 history request.

| Action | First dialog content, ms | Request start / duration, ms | Response | Empty result, ms |
| --- | --- | --- | --- | --- |
| First open | 70 | 32 / 266 | 200 | 340 |
| Reopen | 36 | 9 / 95 | 304 | 110 |

At 341 ms on first open, 1 layout shift scored 0.0019. Visual impact is unknown. Sampling `innerText` may trigger additional layout. In the [workspace history dialog](../../../packages/workbench-ui/src/destinations/history/WorkspaceHistoryDialog.tsx) 130–192, reuse a committed first page within scope, reserve list and footer geometry and revalidate in the background. This dialog is separate from the history destination in C2.

## 8. Proposed budgets and regression plan

### 8.1 · Measure from user action to outcome

Calibrate these initial targets on fixed devices, builds and datasets. Separate loopback, LAN and Relay. Baseline cold boot, warm cache and offline recovery individually. Warm each interaction 5 times, then collect at least 30 valid samples. Report sample size, failure rate, p50, p95 and maximum. For p99, use at least 200 samples and retain outliers. Report cold first runs separately.

| Metric | Boundaries and attribution | Initial target |
| --- | --- | --- |
| Startup | Navigation → shell visible → readable workspace → editable. Split JS, styles, locale, cache and snapshot. | Desktop loopback readable p95 ≤ 800 ms warm and ≤ 2000 ms cold. 0 snapshot requests before pairing succeeds. |
| Click and switch | Input → next feedback paint → readable first view → authoritative refresh. Separate local queuing and service time. | Feedback p95 ≤ 100 ms, readable warm switch ≤ 200 ms, miss to GET ≤ 50 ms and ≤ 1 in flight per key. |
| Send and stream | Send → local pending → Host receipt → first model delta → client receive → first painted text. Separate model wait. | Local feedback p95 ≤ 100 ms and delta-to-paint ≤ 100 ms. 0 duplicate effects, wrong draft deletions or final text differences. |
| Input and scroll | Track event-to-paint, frame intervals, long tasks, anchor offsets and focus under IME and scroll. | At 60 Hz, app main-thread work p95 ≤ 8 ms per frame, settled anchor drift ≤ 2 CSS px and 0 unexpected focus losses. |
| Disconnect and recovery | Track failure start, visible status, network return, first valid event, projection catch-up and readiness. | No repeated notices for short drops. Within 3 s of sustained failure show 1 status. Over 10 minutes of healthy idle Relay operation, require 0 spurious reconnects. |
| Memory | Separate Host heap, external buffers, RSS, renderer heap, canvas, GPU, database and cache by process. Avoid double counting. | After warmup cycle open and close 20 times. Settle 60 s. Compare post-GC median heap for the last 5 versus first 5 cycles. Growth ≤ 10% with no climbing handles or queues. |

Use an ephemeral random correlation ID per interaction and record route class, request category, cache hits, state transitions, queue depth, bytes and durations. Compute local durations with monotonic clocks and align process spans through correlated events. Avoid subtracting unrelated device clocks. Keep aggregates and sanitized samples only. Exclude messages, prompts, paths, credentials, pairing codes, full URLs and personal device IDs.

### 8.2 · Implementation, verification and rollback

1. **Start with A.** Pin deterministic failing cases in Host and Client. Enforce receipt idempotence and conditional deletion, then guard commits and invalidation. Reconcile uncertain external effects by lookup only. Update all callers and contracts together for protocol changes.
2. **Parallelize B, C and D1.** Add timing and render counts first. Separate cache recovery, click scheduling, scoped search, paging, single-pass sidebar and deferred queries. Compare each against the same seeds, devices, load and permissions. Avoid adding savings across changes.
3. **Follow with D2, D3, E and chunking.** Establish 30-minute mixed workloads and 8-hour soak trends. Bound large-object concurrency before residency. Keep evicted cache rebuildable. Stop rollout and revert the affected optimization for scroll jumps, lost text, repeated effects, scope crossings or stale overwrites. Preserve correctness guards.
4. **Verify real environments.** On development H5, use `pnpm accept:env` for offline, 300 ms latency and stream drops. Retest first open, updates and offline assets on production H5. Exercise two-device drafts, Desktop Host restart, multi-Host and Relay. Verify photos, IME and background resume on mobile hardware. Retain build identity, scale, request counts, timeline, failures and teardown results.
5. **Verify visual states.** Cover 1440 × 900, 1180 × 820, 1024 × 640, 860 × 640, 820 × 1180 and 390 × 844. Test light and dark, coarse pointers, reduced motion, narrow split panes and rotation. Capture transitions through completion, failure, retry and interruption. Inspect key frames for in-place content updates, reserved geometry, stable focus and selection, and actionable important errors.

### 8.3 · Evidence boundaries of the initial audit

Client rechecks reproduced snapshot rollback, notification loss, empty slow cache and prefetch blocking. The click waited 1503 ms for dispatch. Immediate EOF yielded 13 opens and 0 notices. After 100 pages the post-GC delta was 17465080 bytes. Digests for 6 key Client and Host files matched before and after the recheck. Artifact measurements during concurrent edits apply only to the identified build.

The initial audit covered source inspection, controlled fault and sizing probes, development H5 offline recovery, production build and desktop-sized H5 network and DOM samples. Implementation checks added cross-viewport H5 screenshot reviews and a local Relay test. Real two-device drafts, mobile photos, a full native desktop pass, public Relay, external model first-token timing, GPU peaks and soak runs remain open. The budgets still need validation.

## Verification overhead

Inspect task durations with `pnpm verify:remote status <id>`. Separate queue, execution and retry times by change type, concurrency and cache warmth. Measure local verification CPU time, peak memory, paging and interaction latency independently. Remote duration alone cannot establish local savings.
