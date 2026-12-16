# History and Full-Stack Search Architecture

[简体中文](../../zh-CN/architecture/history-and-search.md) · [Documentation](../index.md) · [Architecture](../../../ARCHITECTURE.md) · [Product design](../../../DESIGN.md) · [Conversation fork and context carry](fork-and-context-carry.md)

This document defines Ramulus's pure-Ramulus **History & Full-Stack Search** architecture across the Host SQLite store, the Client SDK, multi-Host federation, the shared Workbench UI, and the CLI.

It connects four core goals under one focused, low-overhead indexing kernel:

1. **One pure-Ramulus History hub**: Browse, filter by real-time facets (Time, Project, Workspace, Branch, Executor, Host), and full-text search all **Ramulus conversations (active + archived)** in one fast stream across Desktop, Tablet, and Phone—with **zero background scanning** of external CLI directories (`~/.claude`, `~/.codex`, `~/.pi`, etc.).
2. **True zero-process read-only browsing**: Listing, filtering, searching, and previewing history runs strictly against Host SQLite (`agents`, `turns`, `items`, `conv_fts_docs`, `conv_fts`, `conv_fts_aux`), never spawning external Agent processes, never mutating external directories, and never duplicating external CLI logs into SQLite.
3. **One Host FTS5 engine powering four surfaces**: The same Host-side two-tier contentless SQLite FTS5 trigram + hybrid ranking engine serves the **History Destination**, **in-conversation Find (`⌘F`)**, **Command Palette (`⌘K`)**, and the **CLI (`ramulus history` & `ramulus agent search`)**.
4. **Search-to-action loop with strict authority boundaries**: Every match leads to a zero-side-effect read-only preview, exact turn jumping, and reuse actions (open in Workbench, restore archive, fork, copy context, or export Markdown/JSON) while enforcing strict authorization and credential redaction. External CLI sessions are imported only when the user explicitly triggers per-workspace import (`GET /api/workspaces/:id/native-sessions?unimported=1` + `agent.importNativeSession`).

---

## 1. Module Boundaries and Hard Invariants

### Module Responsibilities

| Module | Role | Source of Truth | Relationship to History |
| :--- | :--- | :--- | :--- |
| **Workbench Sidebar** | Active work tree (`Project → Workspace → Agent`) | Active `HostStore` projection | Focused on current work; archived Agents leave the active tree and remain searchable in History |
| **History** | Cross-time, cross-project, cross-Host recall, full-text search, read-only preview, and reuse | Host SQLite (`agents`/`turns`/`items`) + rebuildable contentless FTS5 indexes | Read-heavy; all mutations go through standard Host commands (`agent.archive`, `agent.archiveBatch`, `agent.fork`, `agent.importNativeSession`) |
| **Plans** | Scheduled automations and `WorkRun` queue | `schedules` / `work_runs` | Scheduled Agent sessions carry `scheduleId` and appear in History with `has:schedule` |
| **Spec** | Structured engineering specs and proposals | Markdown files + `doc_fts` | Indexed under the Spec knowledge subsystem |
| **Browser History** | Embedded browser URL history | Local `ui-store` (`browserData.history`) | Independent of Agent conversation history |

### Architectural Invariants

1. **Zero background external directory scanning**: History never runs background filesystem crawlers against external Agent directories (`~/.claude`, `~/.codex`, `~/.pi`, etc.) and stores no `native_sessions_cache` or `native_fts*` tables in SQLite. External native sessions are discovered strictly on demand for a single workspace when the user opens the Workspace import modal (`GET /api/workspaces/:id/native-sessions?unimported=1`).
2. **One-way layering & Host authority**: Indexing, credential redaction, search ranking, and authorization checks live strictly in `apps/host`. Clients access History solely through `@ramulus/client` and never touch SQLite directly.
3. **Zero streaming hot-path blocking**: `Repo.checkpointItem()` (mid-turn streaming flushes) **never** writes to FTS5. Index writes occur only on finalized `saveItem()` calls and `saveAgent()` metadata updates; full reindexes yield cooperatively to the event loop in 200-agent chunks.
4. **Two-tier contentless FTS5 (zero duplicated body bloat)**: `conv_fts` (primary: titles, metadata, user/assistant prose, plans, errors, compact diff summaries) and `conv_fts_aux` (auxiliary: reasoning and non-read/non-search tool output) use `content='', contentless_delete=1, tokenize='trigram'`. Full text lives once in `items`, and `conv_fts_docs` stores only compact metadata and `text_hash`.
5. **Least-privilege authorization fencing & mandatory redaction**: Remote `DeviceGrant` and `Ramulus-Agent` tokens cannot escape their authorized Workspaces or `agentVisible` scope. Every string entering FTS5 or search snippets passes through `sanitizeHistoryText()` first so secrets and private keys never enter the index.
6. **Fully rebuildable derived indexes**: `conv_fts_docs`, `conv_fts`, and `conv_fts_aux` are derived structures. Local operators can rebuild them cleanly via `POST /api/history/reindex` without altering source-of-truth tables.

---

## 2. System Architecture and Package Ownership

```mermaid
flowchart TB
    subgraph Sources["Host Source of Truth"]
        DB["Host SQLite\nagents / turns / items / turn_usage / reports"]
    end

    subgraph HostEngine["apps/host History & Search Engine"]
        Sanitizer["Sanitize & Redact Pipeline\nANSI strip · Data-URI omit · redact()"]
        ConvIdx["ConversationSearchIndexer\nconv_fts_docs + conv_fts + conv_fts_aux (contentless trigram)"]
        HistSvc["HistoryService\nSingle-table list/facets · 2-tier recall · Smart aux fallback · Auth"]
    end

    subgraph OnDemand["Explicit Per-Workspace Import (No Background Scan)"]
        ImportAPI["GET /api/workspaces/:id/native-sessions?unimported=1\n+ POST /api/commands (agent.importNativeSession)"]
    end

    subgraph Transport["HTTP / SSE & Client SDK"]
        API["Host Routes\n/api/history/* · /api/agents/:id/search · aroundTurn"]
        Dir["HostDirectory Federation\n6s fan-out · Multi-way merge · Offline IDB fallback"]
    end

    subgraph Surfaces["Four Consumer Surfaces"]
        HistUI["History Destination\nDesktop / Tablet / Phone · Facets · Preview · Actions"]
        InChat["In-Conversation Find (Cmd+F)\nFull-thread search · aroundTurn · Virtual scroll · CSS.highlights"]
        Palette["Command Palette (Cmd+K)\nDebounced History hits · Shift+Cmd+F shortcut"]
        CLI["CLI & Built-in Skill\nramulus history · ramulus agent search · ramulus-history"]
    end

    DB -->|"Finalized saveItem / saveAgent"| Sanitizer
    Sanitizer --> ConvIdx
    ImportAPI -->|"Explicit user import"| DB

    DB --> HistSvc
    ConvIdx --> HistSvc
    HistSvc --> API --> Dir

    Dir --> HistUI
    Dir --> InChat
    Dir --> Palette
    API --> CLI
```

### Package Ownership

| Package | Responsibilities | Boundary |
| :--- | :--- | :--- |
| **`packages/core`** | Zod contracts and route constants (`src/history.ts`), pure query parser (`branch:`, `file:`, `exec:`, `has:`, `after:`, etc.), time-bucket resolver, and highlight range utilities (`src/history-query.ts`), `agent.archiveBatch` and idempotent `agent.importNativeSession` options (`src/commands.ts`), `archivedAgentTotal` / `hasNewer` / `newestTurnIndex` / `history.index.updated` (`src/events.ts`), upgraded `AgentSearchHit` (`src/orchestration.ts`). | Pure types and rules; no FS, SQLite, or React |
| **`packages/agents`** | On-demand `listNativeSessions` / `readNativeHistory` adapters used strictly when the user explicitly imports external CLI sessions into a Workspace. | Never scanned in the background by History |
| **`apps/host`** | SQLite schema `v26` (`src/storage/db.ts`, `src/storage/migrations.ts`, `src/storage/repo.ts`), `src/application/history/` (`indexer.ts`, `list-page.ts`, `service.ts`, `export.ts`), `src/history-routes.ts`, enhanced `/api/agents/:id/conversation` (`aroundTurn`/`afterTurn`) and `/api/search/agents`, `GET /api/workspaces/:id/native-sessions?unimported=1`, `snapshotAgents(200)` archive window, idempotent `importNativeSession`, atomic `agent.archiveBatch`, and authorization guards (`scope.ts`, `access.ts`). | Owns authority, persistence, and redaction; no UI |
| **`packages/client`** | `HostClient.history`, `listNativeSessions`, `searchConversation`, `agentById`, `conversation(..., { aroundTurn, afterTurn })`, `searchAgents` archive/message flags (`src/host-client.ts`); `HostStore.loadConversationAroundTurn` / `loadNewerTurns` / `returnToLatestTurns` and `history:` cache invalidation (`src/store.ts`); multi-Host fan-out and IDB offline fallback (`src/host-directory.ts`, `src/history-federation.ts`). | Typed transport and local projections only |
| **`packages/workbench-ui`** | Modular `src/destinations/history/` (`HistoryPage.tsx`, `HistorySidebar.tsx`, `HistoryFilterBar.tsx`, `HistoryList.tsx`, `HistoryPreview.tsx`, `WorkspaceHistoryDialog.tsx`, `QuickHistoryImport.tsx`, `store.ts`, `history.css`), upgraded `Conversation.tsx` + `Thread.tsx` (`ThreadViewHandle.scrollToEntry`, `CSS.highlights`), upgraded `Palette.tsx`, and `shortcuts.ts` (`conversation-find`, `search-history`). | Communicates exclusively via `@ramulus/client` |
| **`apps/cli`** | `src/commands/history.ts` (`list`, `search`, `show`, `export`, `status`, `reindex`) and upgraded `ramulus agent search` in `src/commands/agents-orchestration.ts`. | Uses `@ramulus/client` and standard CLI envelope |
| **`packages/i18n` & `builtins/skills`** | English and Chinese UI strings for History, in-conversation find, and Palette; read-only `builtins/skills/ramulus-history/SKILL.md`. | Skill grants zero extra permissions |

---

## 3. Domain Contracts, Query Language, and Hybrid Ranking

### Unified Contracts (`packages/core/src/history.ts`)

- **Deterministic session key (`HistorySessionKey`)**: `ramulus:<agentId>` (scoped per Host by `HostDirectory` in multi-Host views).
- **`HistorySessionSummary`**: Carries `origin` (`"ramulus"`), `hostId`, `hostName`, optional `cachedOffline`, Project/Workspace/branch/`repoKey` ownership, `agentId`, optional `nativeRef` provenance (for sessions backed by or imported from an external CLI), `title`, `preview`, `executor`, `model`, `state`, `attention`, `archived`/`archivedAt`/`pinned`, lineage links (`parentId`, `forkOf`, `forkMode`, `scheduleId`, `coordinationId`, `profile`), metrics (`turnCount`, `inputTokens`, `outputTokens`, `costUsd`), `modifiedFiles` (up to 16, backed by promoted `agents.modified_files`), `flags` (`HistoryHasFlag[]`), and timestamps.
- **`HistoryMatchSnippet` & `HistorySearchHit`**: Each hit carries `session`, composite `score`, `matchCount`, `matchedFields`, and up to 4 `snippets`. Every snippet contains redacted plain `text` (around 240 chars max) plus exact UTF-16 `highlights: [start, end][]` (`HighlightRange`) computed via `extractSnippetWithHighlights()` so UI surfaces render `<mark>` spans without injecting raw HTML.
- **`HistoryFacets` & `HistoryHostState`**: Every `HistorySessionsResponse` and `HistorySearchResponse` includes real-time facet counts (`total`, `byTime`, `byLifecycle`, `byProject`, `byWorkspace`, `byExecutor`, `byHost`) and per-Host status (`online` | `offline` | `degraded`, reindex state, and `cachedFallbackCount`).
- **Conversation search, status, and export**: `ConversationSearchResponse`, `HistoryIndexStatus`, `HistoryExportResult`, and ephemeral SSE event `HistoryIndexStreamEvent` (`type: "history.index.updated"`, `scope: "ramulus"`).

### Structured Query Parser (`packages/core/src/history-query.ts`)

`parseHistoryQuery(raw, now, tzOffsetMin)` parses free text and structured qualifiers into a normalized AST synchronized with UI filter pills via `formatHistoryQuery()`:

| Syntax | Example | Semantics |
| :--- | :--- | :--- |
| Space-separated terms | `sqlite lock timeout` | Multi-term **`AND`** across all positive terms |
| Quoted exact phrase | `"outcome_unknown" receipt` | Contiguous phrase match combined with `AND` |
| Exclusion term | `worktree -merge` | Excludes records matching the negated term or phrase |
| Space / Project / Workspace | `in:ramulus`, `project:p1`, `ws:api`, `workspace:ws-1` | Filters by Project or Workspace name/ID |
| Branch | `branch:feat/history` | Filters by Workspace Git branch substring |
| Host | `host:studio` | Filters by Host name or ID |
| Executor / Model | `exec:claude`, `by:codex`, `agent:pi`, `model:sonnet` | Filters by executor ID or model substring |
| Lifecycle / State | `is:archived`, `is:active`, `status:failed`, `state:running` | Filters archive state or Agent runtime state |
| File path | `file:storage/repo.ts`, `path:db.ts` | Matches sessions modifying or referencing that path (fast path via promoted `agents.modified_files`) |
| Content flags | `has:diff`, `has:error`, `has:tool`, `has:plan`, `has:attachment`, `has:fork`, `has:report`, `has:schedule` | Filters by session content flags |
| Time bounds | `after:7d`, `since:24h`, `after:2026-11-01`, `before:2026-12-01`, `until:2w` | Relative durations (`h`/`d`/`w`/`m`) or caller-timezone ISO dates (`YYYY-MM-DD`) |
| Auxiliary scope | `scope:reasoning`, `scope:tools` | Explicitly includes or scopes reasoning / tool outputs |

Fault tolerance: unclosed quotes auto-close cleanly, and unrecognized `key:value` tokens (such as URLs or error codes like `ERR:500`) degrade into plain search terms rather than throwing parse errors.

### Smart Two-Tier Trigram + Short-Term Recall and Ranking

SQLite FTS5 `trigram` excels at CJK text, English substrings, file paths, and camelCase/snake_case code identifiers of length >= 3 code points, but cannot index 1–2 character queries (`AI`, `TS`, short CJK words). `HistoryService` handles all query shapes in three paths:

1. **Long terms present (`longTerms.length > 0`)**: Each term with >= 3 code points is safely double-quoted and joined with FTS5 `AND` (`buildFts5MatchExpr`). Recall uses a **primary-first, bounded reverse-rowid** strategy (`ORDER BY rowid DESC LIMIT` via FTS5 native reverse posting-list traversal) so even very broad keywords (`app`, `const`, `return`) stay sub-10ms:
   - **Pass 1 (`{title meta}`)**: recalls high-signal title, branch, and file-path matches first so broad body terms can never bury title hits.
   - **Pass 2 (primary `conv_fts`)**: recalls bounded recent matches across titles, metadata, and primary conversation prose (`user_message`, `agent_message`, `error`, `plan`, `agent_report`, etc.) and BM25-ranks them strictly over metadata without joining duplicated body text.
   - **Pass 3 (secondary `conv_fts_aux` — smart fallback + explicit opt-in)**:
     - When `includeReasoning` / `includeToolOutput` are explicitly `true` (or `scope:reasoning` / `scope:tools` is used), Pass 3 always queries `conv_fts_aux` alongside primary hits.
     - When both flags are omitted (default UI search), Pass 3 is **skipped** whenever Pass 1+2 already produced hits (keeping broad searches clean and fast), and runs **automatically as a zero-hit fallback** if Pass 1+2 returned 0 matches (so searching a rare stack trace, stderr line, or reasoning token still succeeds without flipping a toggle).
     - When explicitly `false` (`includeReasoning=0` / `includeToolOutput=0`), that aux category is strictly excluded even on zero primary hits.
   - Winning sessions (top page only) batch-hydrate their matched `items.data` rows once for snippet and UTF-16 highlight extraction. Multi-term cross-document intersections execute the longest/most selective term first and push the narrowed owner set into SQL for remaining terms.
2. **Short-term-only queries (`longTerms.length === 0 && shortTerms.length > 0`)**: Scans compact session metadata (`agents`) plus a bounded recency-ordered slice of up to **3,000** `conv_fts_docs` rows (hydrating `items` on demand), marking `shortQueryFallback: true` (and `truncated: true` if capped) so clients can transparently inform the user.
3. **Structured filters only (no free terms)**: Skips FTS5 completely and runs a single-table SQLite aggregation & cursor-paginated query (`selectHistoryPage` in `list-page.ts`) with an 8-entry per-DB facet LRU cache invalidated automatically on any write or time-boundary transition.

**Scoring and session aggregation**:
- Column BM25 weights on primary `conv_fts`: `title = 8.0`, `meta = 4.0`, `content = 1.5`; secondary `conv_fts_aux` applies weight `0.6`.
- **Exact-title & title-phrase boost**: Exact title match (`title.toLowerCase() === query.toLowerCase()`) receives a `+3.0` boost; full-query substring title match receives a `+1.5` boost.
- Document hits group by session key:
  - `sessionScore = maxItemScore + 0.15 * ln(1 + totalMatchCount) + titleBoost`
  - When `sort === "relevance"`, recency weighting boosts recent matches gently without burying strong older results:
    `finalScore = sessionScore * (1 + 0.25 / (1 + ageDays / 14))`
- Up to 4 highest-scoring snippets distributed across distinct turns are attached per hit, with exact UTF-16 `highlights` computed against the sanitized text.

---

## 4. SQLite Schema (`v26`) and Incremental Indexing (`apps/host`)

`apps/host/src/storage/db.ts` defines `SCHEMA_VERSION = 26` (upgrading sequentially from `v17+` with rolling WAL-consistent pre-migration backups and atomic rollback). Migration `v26` drops the legacy external-agent tables (`native_sessions_cache`, `native_fts_docs`, `native_fts`, `native_fts_aux`), rebuilds `conv_fts_docs` + contentless `conv_fts` / `conv_fts_aux`, adds `agents.modified_files` and `doc_fts_map`, and trims oversized historical `events` rows to a 32 MiB byte budget.

### Promoted `agents` Columns and Composite Indexes

The `agents` table promotes hot History query fields alongside its JSON `data` blob:

- Columns: `executor`, `state`, `archived`, `archived_at`, `pinned`, `title`, `native_executor`, `native_id`, `turn_count`, `has_diff`, `has_error`, `modified_files` (compact JSON array of up to 32 unique modified paths maintained incrementally on `saveItem`), `created_at`, `updated_at`, `last_seq`.
- Indexes: `agents_workspace`, `agents_archived_state`, `agents_updated_desc`, `agents_archived_updated`, `agents_ws_updated`, `agents_exec_updated`, and partial index `agents_native_ref ON agents(native_executor, native_id) WHERE native_id IS NOT NULL` for O(log N) import deduplication.

### Slim Metadata + Contentless Two-Tier FTS5 Tables

Ramulus conversations use **contentless-delete FTS5** virtual tables (`content='', contentless_delete=1, tokenize='trigram'`, configured with `automerge=8`) paired with a slim metadata table—storing zero duplicated full-text bodies in `conv_fts_docs` and isolating high-churn auxiliary text (`reasoning`, `tool_call` output) from primary inverted lists:

- `conv_fts_docs` (`rowid`, `doc_key`, `agent_id` `ON DELETE CASCADE`, `workspace_id`, `turn_id`, `turn_idx`, `item_id`, `kind`, `field_hint`, `context_label`, `created_at`, `title`, `meta`, `text_hash`, `has_primary`, `has_aux`) with indexes `conv_fts_docs_agent`, `conv_fts_docs_ws_created`, `conv_fts_docs_created`.
- `conv_fts USING fts5(title, meta, content, content='', contentless_delete=1, tokenize='trigram')`.
- `conv_fts_aux USING fts5(aux, content='', contentless_delete=1, tokenize='trigram')`.

Contentless-delete FTS5 eliminates hundreds of megabytes of duplicated text on disk while preserving O(log N) `DELETE FROM <fts> WHERE rowid = ?`, `bm25()`, `{title meta}` column filters, and native `ORDER BY rowid DESC LIMIT` traversal. Periodic Host maintenance runs bounded incremental FTS5 `merge` + `PRAGMA incremental_vacuum` across staggered event-loop ticks.

### `ConversationSearchIndexer` (`apps/host/src/application/history/indexer.ts`)

- **Sanitization (`sanitizeHistoryText`)**: Strips ANSI escapes (`stripAnsi`), replaces large inline base64 data URIs with `[DATA_URI_OMITTED]`, applies `@ramulus/agents` `redact()`, and scrubs PEM private key blocks and common provider tokens (`gh*`, `hf_`, `npm_`) before text enters SQLite FTS5.
- **18 `Item` kinds + virtual `agent_meta`**:
  - `agent_meta`: indexes Agent `title`, Workspace name/branch, executor/model/profile, and active `Goal` text into `title` + `meta`.
  - `user_message` / `agent_message` (only when `streaming === false`): capped at 32 KiB into `content`; mentions and attachments enter `meta`.
  - `tool_call` (skipped while `status === "running"`): `title` into `title`; `toolKind` + `locations` + `diffs` paths into `meta`; compact diff summaries capped at 1.5 KiB into `content`; non-read/non-search tool `output` (or failed tool output) capped at 1.5 KiB head + 768 B tail into `conv_fts_aux` (never indexing raw `read`/`search` file dumps or re-reading spilled multi-MiB log files).
  - `error`, `agent_report`, `note`, `question`, `cross_question`, `plan`, `delegation`, `worktree_op`, `computer_activity`, `subagent`, `follow_up` (skipping `withdrawn` and `admitted`), `fork_marker`, `carried_context` (title/files in `title`/`meta`, summary capped at 2 KiB in `aux` to avoid doubling parent transcript indexing), and `reasoning` (when `streaming === false`, capped at 3 KiB in `conv_fts_aux`). Transient `permission_request` items are excluded so resolved approvals leave no history trace.
- **Hot-path isolation & chunked reindex**: `Repo.checkpointItem()` never calls the indexer, and streaming/running items fast-skip before opening a SQLite `SAVEPOINT`. `Repo.saveItem()` and `Repo.saveAgent()` invoke the indexer hook synchronously within the write transaction only for finalized items/metadata (skipping re-writes when `text_hash` is unchanged). Full rebuilds (`reindex()`) run in 200-agent chunks yielding between chunks and emitting ephemeral `history.index.updated` SSE events; schema migration `v26` and corruption recovery trigger this rebuild asynchronously in the background rather than blocking Host startup.

### Cold-Start `GET /api/snapshot` Archive Window

`Repo.snapshotAgents(200)` returns **all active (unarchived) Agents** plus the **200 most recently updated archived Agents**, alongside `snapshot.archivedAgentTotal` (scoped for remote devices and Agent tokens). Older archived Agents beyond the 200-item window remain fully accessible: opening one hydrates it on demand through `GET /api/agents/:id` or `GET /api/agents/:id/conversation` (which automatically attaches `agent` when `agent.archived` is true or `includeAgent=1`).

---

## 5. On-Demand Local Native Session Import

External CLI sessions (Claude Code, Codex, Pi, Antigravity, Grok Build, and ACP executors) are **never** crawled in the background or stored in History SQLite caches. When a user explicitly opens **Import local** from the History Destination (filter bar, Sources menu, empty state) or from the New Conversation History picker:

- **Fast disk-first discovery with bounded per-adapter deadlines**: `GET /api/workspaces/:id/native-sessions?scope=workspace|all&unimported=1&refresh=1` reads disk-backed executors (`claude`, `codex`, `pi`, `grok`, `agy`) without spawning external CLI processes, bounds slower ACP subprocess adapters with per-adapter `AbortController` deadlines (`3.5s` in multi-adapter queries, `10s` for an explicit single executor), caches briefly per `(workspaceId, scope, executor, profileId, limit)` in memory, and filters out sessions already linked in `agents` or `agent_native_sessions` when `unimported=1`. Cross-directory `scope=all` discovery is restricted to local operators and full-scope DeviceGrants (`403` for restricted grants and `Ramulus-Agent` tokens).
- **Manual Session ID import**: Users can also switch to **Session ID** mode to import any external CLI session directly by `(executor, nativeId)` with optional custom `title` and `sourceCwd`.
- **Idempotent `agent.importNativeSession`**: Accepts optional `restoreIfArchived` (default `true`) and `sourceCwd`. If `(workspaceId, executor, nativeId)` already exists on that Workspace:
  - Active Agent → returns `{ agentId, alreadyExisted: "true", restored: "false" }` without creating a duplicate.
  - Archived Agent with `restoreIfArchived: true` → restores the Agent and any archived ancestors in one transaction and returns `{ agentId, alreadyExisted: "true", restored: "true" }`.
  - Archived Agent with `restoreIfArchived: false` → returns `{ agentId, alreadyExisted: "true", restored: "false" }`.
- Once imported, the conversation becomes a first-class Ramulus Agent indexed automatically into `conv_fts` / `conv_fts_aux` like any other session.

---

## 6. HTTP / SSE Endpoints, Commands, Client SDK, and Multi-Host Federation

### Host Endpoints and Commands

| Endpoint / Command | Key Parameters | Response Contract | Purpose |
| :--- | :--- | :--- | :--- |
| `GET /api/history/sessions` | `bucket`, `after`, `before`, `projectId`, `workspaceId`, `branch`, `executor`, `lifecycle`, `state`, `has`, `sort`, `limit` (1–100), `cursor`, `tzOffsetMin` | `HistorySessionsResponse` | Single-table cursor-paginated Ramulus session list with real-time `facets` and `hostStates` (`cache-control: no-store`) |
| `GET /api/history/search` | `q`, all filter params above, `includeReasoning`, `includeToolOutput` | `HistorySearchResponse` | Two-tier FTS5 + short-query search returning session hits, exact `HighlightRange` snippets, and `facets` |
| `GET /api/history/export` | `key` (`ramulus:<agentId>`), `format=markdown\|json`, `includeTools`, `includeReasoning`, `download=1` | `HistoryExportResult` (JSON) or attachment stream (`download=1`) | Clean, redacted Markdown or JSON transcript export |
| `GET /api/history/status` | — | `HistoryIndexStatus` | Indexed Ramulus agent/document counts, active reindex state, timestamps, and last error |
| `POST /api/history/reindex` | `{ target?: "all" \| "ramulus" }` | `{ started, status }` | Operator-only chunked rebuild of derived `conv_fts*` indexes |
| `GET /api/agents/:id/search` | `q`, `scope=all\|messages\|tools\|errors\|reasoning`, `limit` | `ConversationSearchResponse` | Full-conversation search across all turns of one Agent (not limited to loaded client pages) |
| `GET /api/agents/:id` | — | `Agent` | On-demand hydration for archived Agents outside the cold-start 200-item snapshot window |
| `GET /api/agents/:id/conversation` | `beforeTurn`, `limit`, `sinceSeq`, **`aroundTurn`**, **`afterTurn`**, `includeAgent` | `Conversation` (`hasNewer`, `newestTurnIndex`, optional `agent`) | Bidirectional window loading for jumping to arbitrary turn indexes in long threads |
| `GET /api/search/agents` | `q`, `workspaceId`, `projectId`, `state`, `attention`, `executor`, **`includeArchived`**, **`includeMessages`**, `limit` | `AgentSearchHit[]` | Unified Agent search backed by `HistoryService` FTS5 (supports archived Agents and `matchedIn: "message"`) |
| `GET /api/workspaces/:id/native-sessions` | `scope` (`workspace`\|`all`), `executor`, `profileId`, `limit`, `unimported`, `refresh` | `NativeSessionSummary[]` | Explicit on-demand disk-first external CLI discovery with bounded per-adapter deadlines (`scope=all` operator/full-scope only) |
| `POST /api/commands` (`agent.archiveBatch`) | `{ agentIds: Id[] (1–200), archived: boolean }` | `Receipt` (`succeededIds`, `blocked`, `succeededCount`, `blockedCount`, `affectedCount`, `affectedIds`) | Single-transaction batch archive/restore honoring `getAgentArchiveBlocker` (active runs/open requests/schedules) and archived workspace/ancestor rules |
| `POST /api/commands` (`agent.importNativeSession`) | `{ workspaceId, nativeRef, title?, permissionMode?, restoreIfArchived?, sourceCwd? }` | `Receipt` (`agentId`, `alreadyExisted`, `restored`) | Idempotent external CLI session import deduplicated by `(workspaceId, executor, nativeId)` |

### Multi-Host Federation and Bidirectional Turn Jump

```mermaid
sequenceDiagram
    participant UI as "Workbench UI"
    participant Dir as "HostDirectory (packages/client)"
    participant H1 as "Local / Online Host"
    participant H2 as "Offline / Timed-Out Host"
    participant IDB as "Client IndexedDB Cache"

    UI->>Dir: "history.search(q, filters)"
    par "Parallel Fan-Out (6s per-Host timeout)"
        Dir->>H1: "GET /api/history/search?q=..."
        H1-->>Dir: "HistorySearchResponse (online)"
    and "Offline or Timed-Out Host"
        Dir--xH2: "Disconnected / >6s timeout"
        Dir->>IDB: "offlineFallbackSearch() (up to 40 cached conversations)"
        IDB-->>Dir: "Cached hits (cachedOffline: true)"
    end
    Dir-->>UI: "Merged hits + CompositeProject facets + honest hostStates"

    UI->>Dir: "loadConversationAroundTurn(agentId, targetTurnIndex)"
    Dir->>H1: "GET /api/agents/:id/conversation?aroundTurn=N&limit=30&maxBytes=3145728"
    H1-->>Dir: "Window page (hasNewer: true, newestTurnIndex)"
    Note over Dir,IDB: "Historical windows leave the cached recent turns available"
    UI->>Dir: "loadNewerTurns(agentId) / returnToLatestTurns(agentId)"
    Dir->>H1: "GET /api/agents/:id/conversation?afterTurn=M or tail page"
    H1-->>Dir: "Live tail restored (hasNewer: false)"
```

- **Cache invalidation (`packages/client/src/store.ts`)**: `HostStore` invalidates `history:` `ResourceCache` entries automatically on `agent.upserted`, `workspace.upserted`, and ephemeral SSE `history.index.updated` notifications.
- **Honest offline degradation (`packages/client/src/history-federation.ts`)**: Offline or timed-out Hosts (exceeding `HOST_HISTORY_FANOUT_TIMEOUT_MS = 6_000`) are never silently dropped. They appear in `hostStates` as `offline` or `degraded`, and local IndexedDB fallback searches up to 40 cached conversations per offline Host with `cachedOffline: true`.

---

## 7. Authorization Matrix

All History routes enforce the Host authority model (`apps/host/src/connections/scope.ts` and `apps/host/src/application/agents/access.ts`):

| Endpoint / Action | Local Operator (`Ramulus-Host`) | Remote Device (`DeviceGrant` / `Ramulus-Device`) | Agent Token (`Ramulus-Agent`) |
| :--- | :--- | :--- | :--- |
| `GET /api/history/sessions` & `/search` | Full access to all Ramulus Agents | Requires `read`; strictly filtered to authorized Workspaces | Strictly scoped to `agentVisible` Ramulus Agents |
| `GET /api/agents/:id/search`, `/api/agents/:id`, `aroundTurn` | Allowed | Requires `read` + visible Workspace | Requires `agentVisible` |
| `GET /api/history/export` | Allowed | Requires `read` + visible Agent | Allowed only for `agentVisible` Ramulus sessions |
| `GET /api/history/status` | Allowed | Requires `read` | **Forbidden (`403`)** |
| `POST /api/history/reindex` | Allowed | **Forbidden (`403`)** — local operator maintenance only | **Forbidden (`403`)** |
| `agent.archiveBatch` | Allowed | Requires `operate` + all target Agents visible | Follows existing `agent.archive` rules |

---

## 8. Workbench Surfaces, CLI, and Built-in Skill

### Four Integrated Surfaces

1. **History Destination (`packages/workbench-ui/src/destinations/history/`) & New Conversation History Picker**:
   - Modular views: `HistorySidebar` (pill search box with syntax hint popover, recent local searches, 4-way facet selector for Time / Project / Workspace / Executor, Host sources, Refresh, and operator Rebuild Search Index + Import local sessions actions), `HistoryFilterBar` (bidirectional filter pills, quick flags including Archived / Diff / Error / Include tool output & reasoning toggle, **Import local** trigger, sort menu, batch-select toggle), `HistoryList` (session cards with `<mark>` snippet jumps, offline/reindexing banners, batch archive/restore toolbar), `HistoryPreview` (zero-side-effect read-only transcript viewer without Composer), `WorkspaceHistoryDialog` (instant New Conversation composer picker backed directly by `history.sessions` / `history.search` with workspace/project scope, Active/Archived filters, keyboard navigation, and 1-click jump to full History), and `QuickHistoryImport` (manual local CLI session importer with workspace/all-local-folders discovery, executor filters, and manual Session ID import).
   - Responsive across breakpoints: Desktop (`wide >= 1040`) dual-pane list + preview; Tablet (`720–1039`) slide-out preview sheet; Phone (`< 720`) `BottomSheet` filters + Master–Detail preview stack.
   - With no conversations, the stage offers **Import local** when supported. A search with no matches offers **Clear filters**. On phones, the filter button beside search opens a sheet with grouping options and Host sources.
   - Reuse actions: open in Workbench at matched turn, restore archived session, fork, copy context, and export Markdown/JSON.
2. **In-Conversation Find (`⌘F`, `Conversation.tsx` + `Thread.tsx`)**:
   - Registered as `conversation-find` in `packages/workbench-ui/src/state/shortcuts.ts`.
   - Searches locally when all turns are already loaded; calls `GET /api/agents/:id/search` when `conv.hasMore` is true so match totals reflect the entire thread.
   - Navigates virtualized threads reliably via `ThreadViewHandle.scrollToEntry`, calls `loadConversationAroundTurn` when jumping to unloaded turns (with a return-to-latest pill), filters by scope (`all` / `messages` / `tools` / `errors` / `reasoning`), auto-expands collapsed blocks containing matches, and highlights inline terms via the CSS Custom Highlight API (`ramulus-find` / `ramulus-find-active`) with graceful fallback.
3. **Command Palette (`⌘K`, `Palette.tsx`) & Global Shortcut**:
   - Debounced `api.host.client.history.search()` displays active and archived Ramulus hits with snippets directly inside `⌘K`, plus a one-click jump to full History search.
   - Global shortcut `search-history` (`⇧⌘F`, or `⌥⇧⌘F` in the `web-safe` preset) opens History and focuses the search bar immediately.
4. **CLI (`apps/cli/src/commands/history.ts`) & Built-in Skill (`builtins/skills/ramulus-history/SKILL.md`)**:
   - `ramulus history list | search | show | export | status | reindex` follow the standard JSON envelope and exit codes (`reindex` is `operatorOnly` and rejected with exit code `3` in Pinned Agent Mode).
   - `ramulus agent search` supports `--archived`, `--messages` / `--content`, `--file`, `--after`, and `--before` backed by the same FTS5 index.
   - `builtins/skills/ramulus-history/SKILL.md` guides Agents to recall prior workspace decisions, branches, and file histories via read-only CLI commands within their authorized workspaces.
