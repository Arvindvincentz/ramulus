# Agent integration

[简体中文](../../zh-CN/architecture/agent-integration.md) · [Documentation](../index.md) · [Architecture](../../../ARCHITECTURE.md)

Ramulus integrates external Agents natively and with as little intrusion as possible: it runs the Agent's own CLI and speaks the structured protocol that CLI already provides. It does not embed or patch the Agent, and the Agent keeps its own session and history. The approach follows the owner's ramulbot project (spawn the CLI, JSON over stdio, one adapter per protocol). That project is a design reference only; Ramulus's code is written fresh.

## Capability injection

Agent orchestration, scheduling, Companion, and other Ramulus capabilities use the Agent's native mechanism wherever available (routine single-workspace edits, search, single-tree Git, and native subagents/plans stay on native tools).

For Ramulus-specific awareness and operations, Ramulus uses **Guidance-First Environment Injection**, a **zero-install `ramulus-env` System Skill Router**, and **minimal hard-redline Host authority** ([Skill + CLI architecture](skill-cli-system.md)):

- **Compact scenario-tailored L0 + zero-install `ramulus-env`:** Every Agent launched in Ramulus receives a bounded L0 Environment Guidance header (350 estimated tokens by default, 700 for Companion Main, carrying live zero-I/O `RamulusEnvContext` workspace/repo/asset facts tailored by `GuidanceScenario`: `default`, `spec`, `orchestration`, `browser`, `computer`, or `companion`) alongside an always-on `ramulus-env` index Skill staged strictly inside Host-private session directories (`<dataDir>/library/agents/<agentId>/...`) — zero mutation of user homes or repos and constant `O(1)` prompt overhead regardless of built-in catalog size. `ramulus-env` stays cleanly separated from user Workspace Library's optional `ramulus-skills` router so built-in capabilities never crowd out user skills or pollute `/` slash menus. The built-in engine (`@ramulus/engine`) always loads built-in skills progressively via `load_skill`, and generic ACP executors without native system-prompt append re-arm a compact post-compaction reminder on `compaction_update`.
- **Host authority with minimal hard redlines:** Skills supply guidance and grant zero permissions. Operations execute through `"$RAMULUS_CLI_BIN"` -> `@ramulus/client` -> Host HTTP/SSE API under a session-bound `Ramulus-Agent` token whose live access is derived directly from the Agent record (`permissionMode: "read-only" | "ask" | "auto" | "full"`, `allowedPeerHostIds`, and optional `scopeFence`: `spec`). Interactive workspace sessions (`ask` / `auto` / `full`) hold full workspace-scoped capabilities, while the Host strictly enforces genuine security, isolation, governance, and anti-runaway redlines (human-only approvals and control-plane routes, Pinned Agent Mode, workspace/repo-family visibility, `read-only` write enforcement, explicit domain fences, zero-trust cross-Host allowlists, Companion isolation, and monotonic child attenuation).
- **MCP deferral:** MCP is deferred as a delivery mechanism for Ramulus capabilities. The Workspace Library manages external MCP servers selected by the user.

## Owners

| Concern | Owner |
| --- | --- |
| Declarative registry of 21 external Agents, Custom ACP factory, official ACP Registry client, provenance & native software recipes, adapters, protocol clients, process management | [packages/agents](../../../packages/agents) |
| Built-in direct-provider Agent harness *(currently disconnected from Host and all product surfaces; preserved in-repo)* | [packages/engine](../../../packages/engine) |
| Stdio and Streamable HTTP MCP client pool (Host MCP Health / MCP Router, and dormant `@ramulus/engine`) | [packages/mcp-client](../../../packages/mcp-client) |
| Admission, authorization, SecretVault, isolated profiles, unified AuthSession, software manager & persistence | [apps/host](../../../apps/host) |
| Shared schemas for manifests, accounts, auth sessions, capabilities, entries, commands & events | [packages/core](../../../packages/core) |
| Login-shell PATH/env resolution for GUI-launched Hosts | [packages/host-service](../../../packages/host-service) |

## Integrated Agents and entry points

Ramulus ships **21 built-in external Agent adapters**, alongside dynamically registered **Custom ACP Agents** via the official ACP Registry and custom manifests.

> [!NOTE]
> **Built-in Agent harness (`@ramulus/engine` / `executor: "ramulus"`):** Currently disconnected from the product layer (`apps/host`, Workbench pickers, Onboarding, Settings › Agents, Settings › Accounts, Library targets, CLI, and fixtures) so it is not registered or exposed anywhere in the product. `packages/engine` remains preserved in the repository for potential future reactivation, and `"ramulus"` remains reserved in custom ACP registration to prevent ID collisions.

| Agent | Executor id | Entry point | Protocol |
| --- | --- | --- | --- |
| Codex | `codex` | `codex app-server` | JSON-RPC over stdio (`initialize`, `thread/start`/`resume`/`fork`/`compact`, `turn/start`, `turn/interrupt`, approvals, `account/login/*`) |
| Claude Code | `claude` | `claude --print --input-format stream-json --output-format stream-json --permission-prompts host` | stream-json with `control_request`/`control_response` & subagent visibility |
| OpenCode | `opencode` | `opencode acp` | ACP v1 via `@agentclientprotocol/sdk` |
| Gemini CLI | `gemini` | `gemini --acp` | ACP v1 |
| Pi | `pi` | `pi --mode rpc` | JSON-lines RPC (`prompt`, `steer`, `compact`, `fork`, `set_model`) |

The Host also registers sixteen additional built-in external CLIs through the declarative registry and shared ACP adapter. See the [entry point list](../../../packages/agents/README.md#additional-acp-agents) for Kiro, Kimi Code, CodeBuddy Code, Hermes Agent, GitHub Copilot CLI, Cline, Grok Build, Qoder, Goose, Oh My Pi, DeepSeek Harness, Devin, Antigravity, Kilo, Factory Droid and MiniMax Code.

In addition, operators (or devices with `admin`) can dynamically register **Custom ACP Agents** (any local CLI, `npx`, or `uvx` ACP server with live prompt-free `initialize` verification) or install verified community/vendor servers directly from the official **ACP Registry** (`https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json`, with HTTPS-only downloads and fail-closed SHA-256 verification on binary distributions) via Settings › Agents or `ramulus agents custom-add` / `ramulus agents registry-install`. Built-in integrations are linked directly in the Registry view so users retain first-class auth probes, isolated profiles, and native install recipes.

The Host refreshes the model catalog separately from per-model effort options. When a client selects an OpenCode, Antigravity or DeepSeek Harness model, the Workspace’s Host opens a disposable native session, activates that model and reads its effort options. Successful lookups are shared briefly across clients and invalidated on an executor refresh.

### Connecting a local Magpie catalog

From Settings → Agents, choose Kilo, Factory Droid or MiniMax Code, then Magpie. The Host reads `/v1/models` from its loopback interface without following redirects. It generates native, binding-scoped configuration for `kilo acp`, `droid exec --output-format acp-daemon` or `mcode acp`. A successful model listing only confirms catalog access. Factory Droid also needs a Factory account, either via native login or an optional Factory API key. The Host keeps this key in the Vault and passes it only as `FACTORY_API_KEY`. Kilo can receive a separate gateway key through its child environment. For MiniMax and Droid, use a local gateway that needs no gateway key.

Existing custom definitions with IDs `kilo`, `factory-droid` or `minimax-code` retain priority when upgrading. Remove the custom definition to return to the built-in adapter after reviewing the account and native session mapping. New custom definitions can opt into a private HOME and XDG paths. An ACP binary distribution without an upstream SHA-256 is unavailable. Other advertised channels remain independent.

Permissions, questions, plans, compaction, attachments, native sessions and subagents use each Agent's native mechanism. [Native capabilities](native-capabilities.md)

## Native Global First: discovery and software lifecycle

Ramulus respects existing global CLI installations and configurations before introducing any Ramulus-managed state:

1. **Login-shell environment.** On macOS and Linux, GUI-launched Hosts resolve the user's login-shell `PATH` and toolchain directories (`resolveUserShellEnv`) once at startup (bounded, cached, never failing boot) so Homebrew, nvm, volta, mise, fnm, cargo, uv and `~/.local/bin` installs are discovered immediately.
2. **Provenance detection.** Each discovered binary is inspected via canonical symlinks, package metadata and environment overrides to classify its origin: `homebrew`, `package_manager` (`npm`/`pnpm`/`bun`/`yarn`/`uv`/`cargo`), `native_self_managed`, `standalone_binary`, `ramulus_managed`, or `custom_override`.
3. **In-place lifecycle.** Installs default to the Agent's official global method (`native_default`, such as Homebrew or global npm) with `ramulus_managed` as an explicit sandboxed alternative with atomic swap and version rollback. Updates upgrade in place along the detected provenance rather than shadowing a user's global binary. When an Agent has active turns, updates can be deferred with `whenIdle: true` (`queued_until_idle`) and execute automatically when active turns drain.
4. **Software control & streaming.** Software actions (`check`, `install`, `update`, `rollback`, `uninstall`, `cancel`, batch `checkAll` and `updateAll`) require either the loopback `Ramulus-Host` operator token or a remote device grant carrying `admin`. Live phase, progress and redacted log tails stream over ephemeral SSE `event: software` frames without inflating durable SQLite event logs.

## Accounts, Host SecretVault, unified AuthSession and isolated profiles

1. **Native reuse & local AI discovery.** Existing CLI logins, config files, cloud IAM environments and local gateways (Magpie on `127.0.0.1:3425/v1`, Ollama on `127.0.0.1:11434/v1`, LM Studio on `127.0.0.1:1234/v1`, probed strictly on loopback within 600 ms) are detected and reusable without reconfiguration.
2. **Host SecretVault.** User-supplied API keys, custom gateways and MCP secrets live exclusively on the Host inside AES-256-GCM encrypted `<dataDir>/vault.enc` (`0o600`), protected by macOS Keychain, Linux Secret Service, an external master-key env var, or an owner-only fallback key file (`vaultSecurityLevel`). Secrets are dynamically registered with the output redactor and are never echoed to clients, snapshots, SQLite or logs.
3. **Four-channel unified AuthSession.** Signing in uses one state machine across four channels: native protocol OAuth/device code (`codex` `account/login/start`, ACP `authenticate`), headless CLI device code, Host SecretVault API key/gateway save + binding, and a strictly allowlisted Auth PTY (fixed per-Agent login command — never arbitrary shell commands). The Auth PTY extracts OAuth URLs, device codes and loopback ports for Smart Assist and supports an SSRF-hardened loopback callback relay (`POST /api/auth-sessions/:id/callback-relay`, strictly targeting `127.0.0.1:<detectedPort>`) for remote and mobile clients.
4. **Opt-in isolated multi-account profiles.** By default every Agent shares the user's native home. Users who need separate work/personal accounts can create isolated profiles (`CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `GEMINI_CLI_HOME`, etc.) bound per executor default, project, workspace or single conversation:
   - **Managed isolated directory** (`0o700` under Host data dir): defaults to `cloneBaseConfig: true`, copying non-secret settings, MCP definitions and Skills while strictly excluding auth tokens, credentials and chat history to eliminate cold-start friction.
   - **Mounted external directory**: attaches an existing user-maintained config directory; removing the profile in Ramulus never deletes files on disk.
5. **Authorization boundary.** Auth sessions, SecretVault mutations, profile management and binding changes require either the loopback `Ramulus-Host` operator token or a paired device explicitly granted `admin`.

## Adapter contract

```ts
interface AgentAdapter {
  id: string;                                   // executor id, e.g. "codex", "claude"
  probe(signal?: AbortSignal, env?: EnvRecord): Promise<Readiness>;
  capabilities(): AgentCapabilities;            // see native-capabilities.md
  start(opts: StartOptions): Promise<AgentSession>;
  resume(ref: NativeRef, opts: StartOptions): Promise<AgentSession>;
  fork?(ref: NativeRef, opts: StartOptions): Promise<AgentSession>;
  listNativeSessions?(cwd: string, opts?: { limit?: number }): Promise<NativeSessionSummary[]>;
  readNativeHistory?(ref: NativeRef): Promise<NativeHistoryTurn[]>;
  startProtocolLogin?(req: ProtocolLoginRequest): Promise<AgentProtocolLoginHandle>;
  switchAccount?(input: { accountId: string; workspaceAccountId?: string | null }): Promise<void>;
  logout?(provider?: string | null): Promise<void>;
}

interface AgentSession {
  ref: NativeRef;                               // { executor, nativeId }
  send(input: TurnInput): Promise<void>;
  cancel(): Promise<void>;
  compact?(): Promise<void>;
  answer(requestId: string, answer: PermissionAnswer | QuestionAnswer): Promise<void>;
  events(): AsyncIterable<AgentEvent>;
  close(): Promise<void>;
}
```

`AgentEvent` covers text and reasoning deltas, tool call start/update/finish, subagent lifecycle (`subagent.started`/`updated`/`done`), plan updates, permission requests, questions, token/context usage (`usage`), turn done and typed errors (`transport_lost`, `auth_required`, `model_unavailable`, `session_expired`). Schemas live in `@ramulus/core`.

## Session lifecycle

1. **Discover.** Find the CLI on PATH, read its version and native login state, and report one of `ready`, `needs-login`, `not-installed`, `unsupported`, `error`. Login state is reported by the Agent and never verified independently.
2. **Start or resume.** A new Agent starts a native session. Reopening an Agent resumes its native session by its native id.
3. **Turn.** The Host sends the user's input; the adapter maps native events to `AgentEvent`s; the Host persists them and streams them to clients over SSE.
4. **Requests.** Permissions and blocking questions put the Agent in the waiting state. Other [native questions](native-capabilities.md#questions) remain actionable while work continues.
5. **Cancel.** The Stop button sends the Agent's native interrupt. If the Agent does not confirm with `turn.done` within 15 seconds, the Host closes the session and marks the turn `unknown`. Queued follow-ups are dropped on stop.
6. **Exit and disconnect.** If the process exits mid-turn, the turn is marked `unknown` (an `unknownTurn` entry) instead of failed. The next send resumes the native session by its id. Phase 1 does not inspect the native history to settle an unknown turn automatically.
7. **Host restart.** On start the Host marks turns that were running as `unknown`, expires native requests, and resumes native sessions on the next send. Message questions from a completed turn can still accept a reply on the same native thread. Follow-ups that were still waiting in memory are cleared.
8. **Close.** Resumable sessions are closed after 10 idle minutes and on Host shutdown; process groups are terminated, not orphaned.

### Turn contract

A turn ends when the adapter emits `turn.done`, or an `error` event: the turn then fails, except `transport_lost`, which makes it `unknown` because the Agent may already have acted. After `transport_lost`, `session_expired` or `protocol_error` the Host drops the session and resumes on the next send. Text and reasoning stream by `key`; the Host persists them periodically and sends ephemeral deltas carrying the field's previous length (`offset`), so a client applies a delta only when its copy lines up.

## Storage

The Agent's native session store holds the conversation. The Host's SQLite stores the Ramulus side: the Agent record, its native session reference, the event log streamed to clients, permission and question records, and command receipts.

The [Host README](../../../apps/host/README.md#command-and-recovery-semantics) describes what a receipt establishes and how to recover it when a response is lost.

## Adding an Agent

An Agent that speaks ACP is added as configuration of the ACP adapter (command, args, login command). Any other protocol gets its own adapter implementing `AgentAdapter`. Each adapter has fixture-based protocol tests; live checks against a real CLI are opt-in.
