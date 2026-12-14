# Native permissions, questions, plans and goals

[简体中文](../../zh-CN/architecture/native-capabilities.md) · [Documentation](../index.md) · [Agent integration](agent-integration.md)

Ramulus does not invent its own permission or plan behavior on top of an external Agent. Each of these is the Agent's own native mechanism, surfaced in the Workbench and answered by the user. When an Agent has no native mechanism for something, the UI shows it as unavailable for that Agent with the reason; Ramulus does not simulate it.

## Principles

1. **The Agent asks, the user answers.** A permission request or question comes from the Agent's native protocol, is shown as an `approval` or `question` entry in the conversation, and the user's choice is sent back through the same protocol. No adapter auto-approves.
2. **Native scope, honestly labeled.** The options offered are the ones the Agent offers (for example "allow once", "allow for this session", "deny"). Labels describe the Agent's real scope; Ramulus never shows a scope the Agent does not enforce.
3. **Permission modes map to native modes.** The composer's compact icon permission chip (Read-only / Always ask / Auto / Full access) selects the Agent's own mode. A chip option the Agent cannot express is disabled for that Agent, and defaults/memory step down monotonically to a supported native mode without simulating approvals. Settings › Permissions & defaults edits the selected Host. The Host stores permission defaults, workspace memory, and Full access confirmation records. Every connected client reads the policy of the Host that owns the workspace or Companion. Scheduled plans still require explicit confirmation for Full access.
4. **The Host records, the Agent enforces.** The Host keeps each request, the decision, who made it and when, and delivers it. Enforcement stays inside the Agent.
5. **Pending requests survive the client.** A request waits in the Host until answered, cancelled or the turn ends, so any client can answer it.

## Mapping per Agent

The table describes adapter contracts. Local readiness probes on 2026-12-12 covered Codex 0.177.1, Claude Code 2.1.341, Pi 1.9.1, OpenCode 2.3.2, Gemini CLI 0.73.0, GitHub Copilot CLI 1.0.125, Cline 3.0.76, Grok Build 1.0.106, Qoder 1.1.110, Goose 1.62.0, Oh My Pi 19.4.11, DeepSeek Harness 0.2.2-rc.5, Devin 3000.17.16, Antigravity 1.5.26, Kiro 3.10.2, Kimi Code 2.8.1, CodeBuddy 2.191.0, Hermes Agent 1.0.2. Kiro required sign-in. A handshake verifies protocol availability only. Check each operation against the current runtime and session.

| Capability | Ramulus Built-in (`ramulus`) | Codex (`app-server`) | Claude Code (`stream-json`) | ACP Agents (OpenCode, Gemini, …) | Pi (`--mode rpc`) |
| --- | --- | --- | --- | --- | --- |
| Permission request | Built-in scoped tool policy (`read-only`/`ask`/`auto`/`full`) with `ApprovalRiskView` | `item/commandExecution/requestApproval`, `item/fileChange/requestApproval`, `item/permissions/requestApproval` | `control_request` `can_use_tool` with `--permission-prompts host` | `session/request_permission` with the Agent's options | Extension UI confirm requests |
| Permission modes | `read-only`, `ask`, `auto`, `full` | `approval_policy`, `sandbox_mode` (`read-only`, `ask`, `auto`, `full`) | `--permission-mode` (`read-only`, `ask`, `auto`, `full`) | `read-only` plus live ACP `session/set_mode` (`gemini`, `goose`, `qoder`, `devin`, `kimi`, `hermes`, plus `agy`/`kiro`/`codebuddy` `ask`/`auto` and live `full` fallbacks), live ACP `session/set_config_option` (`copilot` `allow_all`, `cline` boolean `auto_approve`), or launch-time flags/env/session `_meta` with resume-on-switch (`opencode`, `omp`, `deepseek-harness`, `grok` `ask`/`auto`/`full`, `agy`/`kiro`/`codebuddy` `full`) | `read-only`, `auto` (native rules/extensions; no built-in `ask`/`full` modes) |
| Question to the user | Built-in `ask_user` tool | `item/tool/requestUserInput` + MCP elicitation forms | `AskUserQuestion` tool | ACP `elicitation/create` + `elicitation/complete` (when advertised) & `agy` `interaction_` multiple-choice requests | Extension UI select/input |
| Plan / todo | Built-in plan emission | `turn/plan/updated` | `TodoWrite` and confirmed `TaskCreate`, `TaskUpdate`, `TaskList` results | `plan` / `plan_update` session updates | — |
| Session goal | — | `thread/goal/*` | `/goal` | Session commands or verified gateway support, see [Session goals](#session-goals) | Extension command and confirmed branch state |
| Cancel | `AbortController` | `turn/interrupt` | `control_request` interrupt | `session/cancel` | `abort` |
| Compact context | Boundary-safe non-destructive summary compaction (manual & auto) | `thread/compact/start` | `/compact` | — (unless advertised) | `compact` |
| Fork conversation | JSONL session copy | `thread/fork` | `--resume --fork-session` | `session/fork` when advertised (OpenCode, Qoder, Oh My Pi, Antigravity, Kimi Code, Hermes Agent, …); see [Conversation fork and context carry](fork-and-context-carry.md) for all 19 built-in executors (+ Custom ACP) and context-carry fallback | `clone` / `fork` |
| Image attachments | Inline data URL / base64 content blocks | `localImage` input parts | `image` content blocks | ACP image content blocks when supported | Image content attachments |
| Fast service tier | — | `serviceTier: "fast"` on `turn/start` | — | — | — |
| Native session import | Local JSONL session store | `thread/list` + `thread/read` | `~/.claude/projects` JSONL listing | `session/list` when supported | `~/.pi/agent/sessions` listing |
| Native session titles | Append-only JSONL `session_info` + on-demand `generateTitle` + live/offline rename | `thread.name`, `thread/name/updated`, `thread/name/set` | `session_title_changed`, `control_request` `rename_session` & `generate_session_title`, tail JSONL `custom-title`/`ai-title`/`summary` | `session_info_update` + post-turn `session/list` sync (OpenCode, Agy, Grok Build, Devin, Copilot, Goose, OMP, DSH, Qoder, Kiro, Kimi Code, CodeBuddy, Hermes Agent); Devin `_cognition.ai/session/rename`; Gemini & Cline `false` | `get_state().sessionName`, `set_session_name`, tail JSONL `session_info` |
| Subagent visibility | Native parallel `spawn_subagent` (`subagent.*` + isolated child streaming) | `collabAgentToolCall`, `thread/started`, `subAgentActivity`, child thread streaming & `thread/read` hydration | `Agent` / `Task` + `parent_tool_use_id` + `system` `task_*` foreground & background stream | ACP `subagent_update`, `subagent_spawned`/`subagent_state_update`, OpenCode `opencode/child-session`, Antigravity transcript tailing (`AgySubagentTracker`), and subagent `tool_call` stream across all 15 built-in ACP Agents (+ Custom ACP) | RPC `parentToolCallId` + subagent tool stream |

"—" means no native mechanism was found; the Workbench shows the capability as unavailable for that Agent.

The adapter can receive these events when the native runtime makes the corresponding tool available. The tools offered in a specific turn depend on the Agent's configuration, mode and model.

## Session goals

A goal belongs to one native conversation. The runtime owns its objective, status, token counters, budget and elapsed time. Plans describe steps within work. Scheduled work, orchestration and automatic retries have separate lifecycles.

| Integration | Goal entry point observed in local discovery | Workbench behavior |
| --- | --- | --- |
| Codex | `thread/goal/*` on the app server | Native status, usage, budget and controls |
| Claude Code, Antigravity, OpenCode, Grok Build, CodeBuddy, Goose, Devin, Qoder | Built-in `/goal` | Preserve native arguments, including `/goal off` for Goose and `/goal clear` for CodeBuddy |
| Pi | Extension-provided `/goal` | With `@schovest/pi-goal`, show the active branch’s confirmed state and issue controls as native commands |
| Hermes Agent | `/goal` in the 1.0.2 gateway | Offer status, pause, resume and clear only for the verified gateway signature or explicit native support |
| GitHub Copilot CLI | `/autopilot` | Keep its original command and credit units |
| Gemini CLI, Kimi Code, Oh My Pi | No goal command in the observed catalogs | Keep any native tasks and todos separate |
| Kiro | Sign-in required | Retry after native authentication |
| Cline, DeepSeek Harness | No command announcement before the deadline | Allow retry and process later updates |
| Ramulus built-in, Custom ACP | No structured goal adapter | Use advertised native commands if available |

These observations describe the installed command catalogs on 2026-12-12. Results depend on the installed version, extensions, workspace and sign-in. The live catalog takes precedence. Discovery does not prove command execution or status delivery.

The composer’s **+** menu and command picker share the current catalog. Choosing Goal keeps the command prefix outside the editable objective. A removable Goal chip indicates the mode. Click it or press Escape to keep the text as an ordinary draft. An empty objective cannot be sent. Type the command directly to see native shortcuts and prepare the exact argument for review. The user sends it explicitly and confirms a clear operation. A prompt skill named `goal` stays a skill. Pi can expose `/skill:goal` alongside `/goal`. Automatic work in Pi requires the extension’s goal tools, which read-only mode excludes. Pi can clear a completed goal immediately, so the current bar disappears and the original command remains in history.

For Codex, enter `/goal <objective>` in a new or existing conversation. Use `/goal` to refresh, or `/goal pause`, `/goal resume` and `/goal clear`. Prefix a literal control word with `--`, as in `/goal -- pause`. The expandable goal bar shows confirmed native status and usage. Editing a paused goal's budget keeps it paused. Pausing prevents future continuations and can leave the current turn running. Clearing requires confirmation.

The Host admits the initial objective once, binds later changes to the native thread and tracks native continuations without sending another prompt. The adapter refreshes on resume and ignores stale reads or notifications for a different thread. For command-only integrations the composer highlights the command and preserves its wire spelling. It never infers completion from assistant prose.

## Plans

The Host validates native question IDs, selection cardinality, required values and choice membership before delivery. Invalid input leaves the question open. Each concurrent request resolves independently. ACP compaction progress and explicit cancellation or failure produce no success event.

Plan updates from the Agent render as a `plan` entry. Ramulus does not write plans back into an Agent unless the Agent's protocol supports it.

## Capability declaration

Each adapter declares these capabilities in its `capabilities()` result (see [Agent integration](agent-integration.md#adapter-contract)): permission request kinds, permission modes, questions, plans, cancel, steer, resume, fork, model catalog, model effort options, context compaction (`compact`), multimodal attachments (`attachments`), Fast tier (`fastTier`), native session discovery (`nativeSessions`), native session titles and rename write-back (`nativeTitles`, `renameNativeSession`), subagent streaming (`subagents`), native slash command discovery (`slashCommands`), goal observation (`goalState`), goal controls (`goals`) and native code review (`review`). The Workbench enables controls based on these declarations and the current session catalog.

## Native session titles

Ramulus synchronizes conversation titles across all 19 built-in executors (+ Custom ACP) through each runtime's native protocol while preserving explicit user renames:

- **Incoming titles (`session.title`)**: Codex (`thread.name` + `thread/name/updated`), Claude Code (`system/session_title_changed` + Turn-1 `generate_session_title`), Pi (`get_state().sessionName` on open and post-turn/handled-command refresh), ACP agents (`session_info_update` including pre-open/replay frames, filtering `_meta`-only and placeholder updates, plus bounded post-turn `session/list` sync where `sessionCapabilities.list` is advertised), and the built-in `@ramulus/engine` (persisted `session_info` + Turn-1 `generateTitle`). Gemini CLI and Cline declare `nativeTitles: false` because their ACP servers expose neither title push nor `session/list`.
- **Bidirectional rename (`agent.rename` / `/rename`)**: Marks `titleSource: "user"` (so automatic native titles never overwrite explicit user names) and writes back natively through `thread/name/set` (Codex), `control_request` `rename_session` (Claude Code), `set_session_name` (Pi), `_cognition.ai/session/rename` (Devin when `agentCapabilities._meta["cognition.ai/sessionRename"]` is advertised), or live/offline `EngineSessionStore.setTitle` (`ramulus`). When a rename-capable external session is idle or offline, the Host stores `pendingNativeTitle` in SQLite and flushes it automatically on the next session resume.
- **Discovery and import**: Disk JSONL scanners read tail-appended title records (`custom-title` > `ai-title` > `summary` > `agent-name` for Claude Code, tail `session_info` for Pi and `@ramulus/engine`, and `session_index.jsonl` `thread_name` plus Codex v2 `Thread.name` for Codex) so imported and indexed sessions keep their latest native titles.

## Native slash commands and code review

Every Agent executor exposes its native `/` slash commands and skills through `AgentAdapter.listCommands(cwd, options)` (for pre-turn discovery with a Host-owned TTL single-flight cache) and live `commands.updated` session events (`agent.commands.updated` SSE):

- **Claude Code**: reads `response.commands` from `initialize` (with `--no-session-persistence` and hooks disabled during cold discovery).
- **Codex**: reads `skills/list` (refreshing on `skills/changed`), resolves structured `UserInput.skill` paths strictly from its session-owned trusted map, and exposes native `review/start` (`delivery: "inline"`) through the `agent.review` Host command.
- **Pi**: reads `get_commands` (`extension`, `prompt`, `skill`) and preserves `/skill:<slug>` invocation text.
- **All 15 built-in ACP executors + Custom ACP** (`opencode`, `gemini`, `grok`, `copilot`, `kiro`, `kimi`, `codebuddy`, `hermes`, `cline`, `omp`, `goose`, `devin`, `qoder`, `deepseek-harness`, `agy`, plus Custom ACP): capture `available_commands_update` (including pre-`session/new`-response frames) and delete disposable probe sessions when advertised.
- **Built-in `@ramulus/engine`**: exposes capability-gated Host actions and adopted Library skills with explicit skill instruction injection.

The Host merges capability-gated session actions (`/compact`, `/review`, `/fork`, `/clear`, `/rename`), linked Composer controls (`/model`, `/effort`, `/fast`, `/permissions`), adopted Library skills, and native Agent commands via `GET /api/workspaces/:id/slash-commands`, stripping internal filesystem paths before returning to clients and never hijacking native commands when an executor lacks the matching Host capability.
