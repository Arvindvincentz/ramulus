# Identifiers, References, Directives, and Protocol Markers

[简体中文](../../zh-CN/architecture/identifiers-and-references.md) · [Documentation](../index.md) · [Architecture](../../../ARCHITECTURE.md)

Ramulus spans multiple execution surfaces — Workbench threads, Companion conversations, History previews, Spec documents, Orchestration graphs, CLI commands, and multi-Host deep links. Agents and external runtimes routinely emit entity IDs, native session IDs, cross-surface links, inline directives, and runtime protocol envelopes inside Markdown prose.

This document defines the single canonical grammar, parsing pipeline, Store-backed resolution rules, UI presentation, degradation rules, and AI authoring conventions shared across `@ramulus/core`, `@ramulus/client`, `@ramulus/host`, `@ramulus/cli`, `@ramulus/profile`, and `@ramulus/workbench-ui`.

## 1. Identifier taxonomy

### 1.1 Ramulus entity IDs and multi-Host scoping

Host-minted IDs use a short type prefix followed by a 12-character lowercase alphanumeric suffix (`<prefix>-<id>` or `<prefix>_<id>`). Multi-Host client projections wrap remote IDs with `<sourceKey>~<encodeURIComponent(rawId)>`.

| Kind | Prefix(es) | Canonical `ramulus://` URI | Primary destination |
| --- | --- | --- | --- |
| Agent | `a-` | `ramulus://agent/[<hostId>/]<agentId>` | Workbench `agent:<id>` tab |
| Session (Ramulus) | `ramulus:<agentId>` | `ramulus://session/ramulus/<agentId>[?host=<hostId>]` | Workbench `agent:<id>` tab (or History preview) |
| Session (Native) | `native:[<hostId>:]<exec>:<nativeId>`, `<exec>:<nativeId>`, `custom:<slug>:<nativeId>`, bare `nativeId` | `ramulus://session/native/<exec>/<encodedNativeId>[?host=<hostId>]` | Linked Agent/Companion tab if managed; otherwise opens History searching by `nativeId` |
| Workspace / Worktree | `w-`, `companionfs_*`, `hostfs_*` | `ramulus://workspace/<workspaceId>` (alias `worktree`) | Workspace active Agent or new draft |
| Project | `p-` | `ramulus://project/<projectId>` | Workbench `project:<id>` tab |
| Coordination / DAG | `cord-`, `coord-` | `ramulus://coordination/<coordinationId>` (aliases `coord`, `graph`) | Workbench `graph:<id>` tab |
| Assignment | `asgn-`, `asg-` | `ramulus://assignment/<assignmentId>` (alias `asgn`) | Owning Agent tab or Coordination graph |
| Agent Report | `rep-` | `ramulus://report/<reportId>[?assignment=<assignmentId>]` | Reporting Agent tab or Coordination graph |
| Cross-Agent Question | `xq-` | `ramulus://question/<questionId>` | Target Agent tab or Coordination graph |
| Worktree Operation | `wtop-` | `ramulus://worktree-op/<operationId>` (alias `wtop`) | Target Workspace or Agent tab |
| Companion | `companion-`, `cmsg-`, `cturn-`, `trig-`, `cw-` (or Companion slug) | `ramulus://companion/[<hostId>/]<companionId>` | Companion talk view |
| Companion Matter | `cm-` (or Matter slug) | `ramulus://matter/<slugOrId>[?companion=<companionId>]` | Companion matters view |
| Spec Change / Source | `spc-`, `ks-` | `ramulus://spec/<sourceId>/<relPath>[?change=<changeId>]` | Spec destination |
| Plan / Schedule | `s-` | `ramulus://plan/<scheduleId>` (alias `plans`) | Plans destination |
| Plan Run | `r-` | `ramulus://run/<runId>[?plan=<scheduleId>]` (alias `runs`) | Plans run detail |
| Computer Session | `cs-` | `ramulus://computer/<sessionId>[?host=<hostId>]` | Workbench `computer:<id>` tab |
| Browser Session | `br-` | `ramulus://browser/<sessionId>[?host=<hostId>]` | Workbench `browser:<id>` tab |
| Terminal | `term-` | `ramulus://terminal/<terminalId>[?workspace=<workspaceId>]` (alias `term`) | Workbench `term:<id>` tab |
| Library Entry | `lib-` | *(classified entity prefix; opened via Library)* | Library destination |
| Artifact | `cart-`, `artifact:<name>` | `ramulus://artifact/<nameOrId>` (alias `artifact:<name>`) | Artifact preview modal / file viewer |
| Workspace File / Diff | workspace-relative, `file://`, `vscode://file/...` | `ramulus://file/<workspaceId>/<path>[#L<line>[-L<end>]]`, `ramulus://diff/<workspaceId>[/<path>]` | File viewer / Diff view beside |
| GenUI Surface | `gen_` | `::genui{id="<id>" title="..."}` | Inline sandboxed GenUI card |
| Host / Pairing / Share | `h-` / host ID | `ramulus://host/<hostId>`, `ramulus://pair#...`, `ramulus://invite#...`, `ramulus://share#...` | Host settings / Pairing / Share intake |

### 1.2 Native session IDs (first-class identity)

External Agent runtimes own their own session IDs (UUIDs for Claude Code / Codex / Antigravity / Grok, `thread_*`, `ses_*`, `pi-rpc-*`, custom ACP IDs that may contain `:` or `/`). Ramulus tracks native sessions across four places:

1. **Active managed session**: `agent.nativeRef` and `companion.nativeRef`.
2. **Prior sessions after mid-conversation executor switch**: `agent.nativeSessions[]`.
3. **Projected native subagents**: `agent.nativeSubagent.nativeId`.
4. **Unimported disk / ACP sessions**: Host `native_sessions_cache`, addressable by `native:<hostId>:<executor>:<nativeId>`, `native:<executor>:<nativeId>`, `<executor>:<nativeId>`, or `ramulus://session/native/<executor>/<encodedNativeId>`.

One pure parser in `@ramulus/core` (`parseSessionIdentifier`) handles all forms — including `custom:<slug>` executors, colons or slashes inside `nativeId`, and multi-Host `source~encoded` prefixes — and is shared by Host History, CLI `ramulus history`, Client SDK, and Workbench UI. Its built-in `KNOWN_EXECUTOR_IDS` registry recognizes 26 executor IDs (`claude`, `codex`, `pi`, `ramulus`, `opencode`, `gemini`, `copilot`, `kiro`, `kimi`, `codebuddy`, `hermes`, `cline`, `grok`, `grok-build`, `qoder`, `goose`, `omp`, `deepseek-harness`, `kilo`, `factory-droid`, `minimax-code`, `devin`, `agy`, `amp`, `auggie`, `qwen-code`) covering 21 external adapters, the reserved `ramulus` ID and recognized aliases or external IDs, while also accepting Host-catalog dynamic executors via `knownExecutors`.

## 2. Layered parsing and rendering pipeline

```text
Raw text (Agent reply / Companion message / History transcript / Spec / Context bundle)
  │
  ├─► 1. Protocol Envelope Scanner (@ramulus/core · fence-safe)
  │     Splits Ramulus & external runtime XML/comment envelopes:
  │       • hide: bootstrap-only system wrappers
  │       • collapse: meaningful runtime notices (<carried_context>, <system-reminder>,
  │                   <task-notification>, <teammate-message>, <turn_aborted>, local commands)
  │       • callout: protected human blocks (<!-- ramulus:human:start --> ... <!-- ramulus:human:end -->)
  │
  ├─► 2. Streaming Stabilizer & Block Directive Registry (@ramulus/core + marked)
  │     • Suppresses incomplete `::directive{...` and `[label](ramulus://...` tails while streaming
  │     • Unified `::name{k="v"}` block directive parser (`::genui{...}`, extensible)
  │     • Third-party adapter normalization (Codex `\uE200visualize\uE202...\uE201`)
  │
  ├─► 3. Inline Reference & Entity Resolution (@ramulus/core + workbench-ui HostStore index)
  │     • Explicit links: `[Label](ramulus://...)`, `[Label](artifact:...)`
  │     • Explicit session keys: `ramulus:<agentId>`, `native:[<host>:]<exec>:<id>`, `<knownExec>:<id>`
  │     • Store-verified bare entity IDs & bare native session IDs inside inline code or prose
  │       (strictly verified against live HostStore to guarantee zero false positives on ordinary text/UUIDs)
  │
  ├─► 4. Unified Capsule UI & Navigation (@ramulus/workbench-ui)
  │     • Renders generous-radius `.inline-material` capsule chips with sculpted 16×16 duotone icons,
  │       executor marks, live status dots, hover metadata, and one-click navigation / split-open
  │     • Managed-first native session lookup:
  │         HostStore managed Agent/Companion → History native preview → calm fallback badge with copy
  │
  └─► 5. Single-Source Degradation (@ramulus/core)
        One degradation function drives clipboard plain text, rich HTML export, TTS speech synthesis,
        and Companion/History one-line previews so internal markup never leaks into previews or speech.
```

## 3. Compatibility and zero-false-positive rules

- **Explicit canonical links always parse**: `[Title](ramulus://...)` and `[Name](artifact:...)` are preserved safely through `DOMPurify` (stored on `data-ramulus-href` with keyboard-focusable `href="#"`, never allowing arbitrary executable schemes).
- **Bare IDs require verification**:
  - Inside fenced code blocks (` ``` ` / `~~~`) and `<pre>`, raw IDs and envelopes are never rewritten.
  - Inside inline `<code>` and prose outside existing `<a>`, a bare prefixed ID (`a-xxx`, `w-xxx`, `asgn-xxx`, `cord-xxx`, `rep-xxx`, `spc-xxx`, `s-xxx`, `r-xxx`, `cs-xxx`, `br-xxx`, `term-xxx`, `companion-xxx`, `@a-xxx`, `@w-xxx`) or bare native session ID (e.g. a UUID or `thread_*`) is upgraded into a clickable chip **only when it resolves to a known entity in the live `HostStore` index**. Unknown strings remain literal text/code.
  - Explicit session keys (`ramulus:<id>`, `native:<exec>:<id>`, `native:<host>:<exec>:<id>`, `custom:<slug>:<id>`, and `<knownExecutor>:<id>` where `<knownExecutor>` is a registered built-in executor) always parse as session references and render either a resolved Agent/History chip or a calm unresolved session chip with executor identity and copy affordance.
- **Authorization honesty**: Unimported `native:*` sessions remain forbidden (`403` / exit code `3`) to Agent tokens per `ramulus-history`, while human operators clicking a native session chip in the Workbench UI preview or import it through their operator session.

## 4. Protocol envelope presentation policy

| Envelope / Marker | Source | Default UI policy | Plain-text / TTS / Preview |
| --- | --- | --- | --- |
| `<ramulus-library-context>`, `<ramulus-env-reminder>` | Ramulus prompt-fallback staging | `hide` | Stripped |
| `<environment_context>`, `<permissions instructions>`, `<INSTRUCTIONS>`, `<user_instructions>`, `<collaboration_mode>`, `<local-command-caveat>` | External CLI bootstrap | `hide` | Stripped |
| `<carried_context ...>` | Ramulus fork / executor switch | `collapse` (concentric disclosure card) | Compact summary / stripped in speech |
| `<system-reminder>`, `<task-notification>`, `<teammate-message>`, `<turn_aborted>` | External runtimes | `collapse` (quiet outline disclosure pill) | Compact label or stripped |
| `<command-name>` / `<command-message>` / `<command-args>` / `<local-command-stdout>` | Native CLI slash commands | `collapse` (compact command disclosure) | Command label |
| `<!-- ramulus:human:start[:id] --> ... <!-- ramulus:human:end -->` | Protected human notes | `callout` (protected human note block) | Inner prose preserved |

## 5. Teaching Agents to output canonical references

Per Ramulus's guidance-first architecture ([Skill + CLI architecture](skill-cli-system.md)):

- Keep L0 Environment Guidance compact (350 estimated tokens by default, 700 for Companion Main): mention standard Markdown `[Title](ramulus://...)` links in one concise line.
- Document the complete canonical `ramulus://` link grammar, session key rules, and anti-fabrication discipline in `builtins/skills/ramulus-core/references/identifiers-and-links.md`, cross-linked from `ramulus-core`, `ramulus-orchestration`, `ramulus-history`, and `ramulus-companion-main`.
- Agents are taught to emit `[Descriptive Title](ramulus://agent/<id>)` (or the matching resource URI) when referencing Ramulus objects in user-facing replies, while the renderer remains broadly compatible with raw IDs, `@mentions`, `native:` keys, and `artifact:` links.

## 6. Package ownership

| Layer | File(s) | Responsibility |
| --- | --- | --- |
| `@ramulus/core` | `src/identifiers.ts` | Executor registry, host-scope helpers, session ID parser/formatter, entity prefix classifier, `ramulus://` URI parser/formatter, generic `::directive{...}` parser, protocol envelope scanner, and single-source markup degradation |
| `@ramulus/host` | `src/application/history/service.ts` | Consumes `parseSessionIdentifier` for History preview/export (including `custom:<slug>` executors) |
| `@ramulus/cli` | `src/commands/history.ts` | Consumes `parseSessionIdentifier` & `formatSessionKey` for `ramulus history` commands |
| `@ramulus/profile` & `builtins/skills` | `src/resolver.ts`, `builtins/skills/ramulus-core/references/identifiers-and-links.md` | Teaches Agents canonical `ramulus://` linking within the L0 token budget |
| `@ramulus/workbench-ui` | `src/model/ramulus-entities.ts`, `src/model/ramulus-navigation.ts`, `src/markdown.tsx`, `src/workbench/UserMessageContent.tsx`, `src/shell/Palette.tsx`, `src/workbench/Sidebar.tsx`, `src/workbench/EntityIdChip.tsx`, `src/workbench/rich/ProtocolEnvelopeBlock.tsx`, `src/workbench/Right.tsx`, `src/workbench/GraphInspector.tsx`, `src/workbench/CarriedContextCard.tsx`, `src/workbench/OrchestrationCards.tsx`, `src/workbench/preview/DocumentPreview.tsx`, `src/destinations/SpecViews.tsx`, `src/destinations/history/*`, `src/destinations/plans-views.tsx`, `src/companion/CompanionSettingsView.tsx`, `src/workbench/export-chat.ts` | Live `HostStore` + History-cached entity & native-session index, executor-branded inline capsule chips with right-click context menu (Open / Open beside / Copy ID / Copy `ramulus://` link), `⌘K` & Sidebar paste-any-ID/URI instant jump, full coverage across user bubbles, document previews, Knowledge, Orchestration, Companion & Plans, protocol envelope disclosures, and clean export/notification/TTS degradation |
| `@ramulus/desktop`, `@ramulus/mobile`, `@ramulus/relay` | `apps/desktop/src/main/deep-links.ts`, `apps/mobile/src/main.ts`, `apps/relay/src/push-gateway.ts` | OS-level deep-link parsers and push gateway delegate to `@ramulus/core`'s `parseRamulusUri`, supporting every `ramulus://` entity, native session, and `ramulus://plan/` / `ramulus://run/` route |
| `@ramulus/cli` | `apps/cli/src/commands/introspection.ts`, `history.ts`, `agents-orchestration.ts` | Adds `ramulus resolve <id-or-uri> [--offline] [--json]`; `history`, `agent show/context/send/read`, and `--ref` accept canonical `ramulus://` URIs, multi-Host scopes, and custom ACP native session keys |
