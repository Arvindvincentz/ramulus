# @ramulus/engine

[简体中文](README.zh-CN.md)

Built-in direct-provider Agent executor (`id: "ramulus"`).

> [!NOTE]
> **Product status: Disconnected (preserved in-repo).** The built-in Agent harness (`@ramulus/engine`) is currently disconnected from `apps/host` and all product surfaces (Workbench, Onboarding, Settings, Accounts, Library, CLI, and fixtures). Ramulus currently focuses exclusively on native external Agent CLIs and Custom ACP Agents (`@ramulus/agents`). This package and its unit tests remain intact in the repository for potential future reactivation.

Implements the shared `AgentAdapter` / `AgentSession` contract with zero external CLI dependency. When wired, it executes inside the Host using credentials resolved from the Host `SecretVault` (honoring per-workspace/project/agent `authBindingOverride` priority) or local gateways (such as Magpie, Ollama and LM Studio); does not own authorization.

The retained `ask_user` tool supports individual and whole-request skips. A skipped request returns a non-error tool result. A cancelled turn still follows the normal interruption path.

With a Host adoption snapshot, only an active `ramulus-genui` enables visual prompts and advertises `create_genui`. Standalone callers without a snapshot retain the default behavior.

## Capabilities

- **Dual-mode assistant, progressive skills, hooks & multimodal attachments (`src/index.ts`, `src/hooks.ts`)**: Auto-detects `"coding"` (Git repositories, auto-loading bounded `AGENTS.md`) vs `"general"` (everyday knowledge work) or honors explicit `StartOptions.assistantMode`. Supports `imageInput: true`, `fileAttachment: true`, `questions: true` (`ask_user`), `nativeSubagents: true` (parallel `spawn_subagent` with read-only scoping and usage rollups), and `skillInjectionMode: "builtin"` (always-on compact L0 Environment Guidance from `library.instructions` plus progressive-disclosure `load_skill` + `references/*.md`, where `source === "builtin"` Ramulus skills always stay in a compact 1-line-per-skill `load_skill` catalog and are never dumped inline into the system prompt, while user Library skills retain inline-when-small / progressive-when-large behavior). Executes operator-approved Workspace Library Hooks (`session-start`, `on-prompt`, `before-tool`, `after-tool`, `turn-end`). Persists lightweight media path references in JSONL and lazily rehydrates recent media for providers.
- **Providers (`src/providers.ts`)**: Streaming SSE clients with idle-stall timeout, transient retry/backoff, and estimated USD cost reporting for:
  - **Anthropic Messages API**: prompt caching (`cache_control: ephemeral`), extended thinking (`effort` -> `thinking.budget_tokens` with `signature` replay), native PDF `document` blocks, tool-result images, and role-alternation merging.
  - **OpenAI & OpenAI-compatible gateways**: `/v1/chat/completions`, `/v1/models`, `/v1/images/generations`, reasoning-effort discovery, `reasoning_content` preservation for non-OpenAI reasoning gateways, `stream_options` fallback, and tool-image follow-up parts.
  - **Google Gemini**: `streamGenerateContent` with multi-tool `functionResponse` batching, `thoughtSignature` preservation, JSON Schema sanitization, `thinkingConfig`, `finishReason` handling, cached token accounting, native PDF `inlineData`, and Imagen image generation.
- **Built-in tools & resilient MCP (`src/tools.ts`, `src/web-tools.ts`, `src/python-tool.ts`, `@ramulus/mcp-client`)**:
  - Symlink-safe, workspace-fenced `read_file` (with binary detection & truncation footers), `read_image`, `read_attachment_section`, `write_file`, `edit_file` (safe replacement with ambiguity detection, `replace_all`, and atomic multi-`edits`), `delete_file`, `move_file`, `list_files`, `glob_files`, regex/glob/context-capable `grep_search`, streaming process-group-reaped `run_command` and managed `uv` `run_python`, cascading `web_search` (Tavily / Brave / Exa / SearXNG / DuckDuckGo fallback), SSRF-hardened `fetch_url`, `generate_image`, `ask_user`, `update_plan`, `spawn_subagent`, and `load_skill`.
  - Shell and Python tools pause their output pipes while the Host drains queued output. Resuming a compacted conversation or forking its current context seeks to the retained messages. Selecting a historical turn reads the full transcript. Readers and atomic rewrites process JSONL in batches.
  - Large compacted archives without a stored byte offset rebuild it on first resume. A small, checksummed `.jsonl.resume` file lets new Engine processes reuse it for the same file revision. A missing, damaged or unwritable index falls back to JSONL replay.
  - Workspace text search streams ripgrep matches and context lines, stopping at the first match beyond the result limit. The built-in directory walker handles systems without ripgrep.
  - Consecutive read-only / isolated tool calls and sibling subagents run in parallel (bounded concurrency), while mutating/interactive tools serialize cleanly. Granular scoped session grants (`computePermissionGrant`) and structured `ApprovalRiskView` govern `ask`/`auto`/`full` modes.
  - Parallel fault-tolerant MCP server startup (`Promise.allSettled`), server instruction injection, `mcp_list_resources` / `mcp_read_resource`, multimodal MCP image content extraction, bounded text outputs, and transparent single-retry reconnection.
- **OS execution sandbox (`src/sandbox.ts`)**: Sensitive host path guard (`~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`, `~/.docker`, `~/.config/gh`, `~/.config/gcloud`, `~/.npmrc`, `~/.netrc`, `~/.git-credentials`, browser profiles/cookies, `<RAMULUS_HOME>/host/vault*`, `<RAMULUS_HOME>/host/token`), canonical symlink path fencing, broad secret env stripping (preserving scoped `RAMULUS_AGENT_TOKEN`), optional network isolation (`(deny network*)` / `--unshare-net`, enabled by default for package-free `run_python`), honest sandbox status/warnings, and fail-closed `RAMULUS_ENGINE_REQUIRE_SANDBOX=1` support.
- **Resilient session persistence (`src/session-store.ts`)**: Crash-tolerant JSONL sessions with per-turn `turnIndex` anchors, atomic header-preserving `rewrite`, tool-call history sanitization (guaranteeing zero dangling `tool_use` on cancel/abort), boundary-safe non-destructive `compaction` records (plus automatic context-window compaction), lossless turn-level `fork` (`fromTurnIndex` / `fromNativeTurnId`), bounded head/tail + `(mtimeMs, size)` LRU cached `listNativeSessions` / `scanAll` / `scanEngineSessions`, and bounded streaming `readNativeHistory` / `readNativeHistoryPage`. The first page builds a bounded in-memory index of turn offsets. Later pages seek within the same file revision. Rewritten or appended files rebuild the index on their next read.

- Entry: `src/index.ts`
- Workspace dependencies: `@ramulus/core`, `@ramulus/mcp-client`

[Source organization](../../docs/en/architecture/source-organization.md) · [Layering](../../docs/en/architecture/layering.md)
