# @ramulus/cli

[简体中文](README.zh-CN.md)

## Continue a session

Run `ramulus agent compact [agentId] [--instructions <text>]` to compact context. The target defaults to `RAMULUS_AGENT_ID`. A running Agent receives a queued receipt. To continue after compaction, queue one next step with `ramulus agent send <agentId> --mode queue --text "<next step>"`, check both receipts and end the current turn. An idle Agent compacts immediately. To continue in a new session, use `ramulus agent handoff --workspace <workspaceId> --summary "<goal and next step>"` without `--target`.

## Start with a summary

```sh
ramulus status
ramulus worktree ps --since 1d
ramulus agent list --workspace current --limit 5
ramulus agent delegate --help --full
```

`worktree ps` shows up to ten worktrees in one repository on the selected Host. The time filter uses workspace creation and unarchived Agent updates, retaining active work and pending attention. Use `--workspace branch:main` with `agent list` or `worktree ps` for a unique match. Choose a remote workspace explicitly.

Use text for quick checks and `--full` for details. Scripts keep the original `--json` result by default. Commands advertising `summaryVersion: 2` support `--json --output-version 2` or the process variable `RAMULUS_CLI_OUTPUT_VERSION=2`. Check for `viewVersion: 2` before consuming a summary. Check `total`, `truncated` and `omittedAttention` on summary lists. Use `--full --json` for all fields and the original list scope when no limit was specified. Files, patches and exports retain their original format.

Keep the original command ID after a write. Never repeat a write to change its output format. See [following a task](../../docs/site/en/guides/orchestration.md) for the different IDs.

Use `ramulus worktree link <workspaceId> --agent <agentId>` to associate a session with another checkout of the same project and repository. Use `ramulus worktree link <workspaceId> --clear` to remove the link. The session keeps its working directory.

### Compatibility notes

Use `ramulus commands agent --json` to check available views. In a bound session, `ramulus agent delegate "Review the changes" --permission-mode read-only --wait` inherits the workspace and parent. Pass `--executor` when there is no parent. If a Suite requires a role, include `--profile`. Inline waiting requires a version that advertises it. For scripts, `--output-version 1` overrides a process-wide summary preference. Use `-q` for IDs on supported lists. Check the scope before using those IDs in a pipeline.

In a bound Agent session, asynchronous `agent delegate` and `assignment apply` request a parent turn when reports arrive. Use `--no-wake` for a report card only, or `--wait` to read results inline without requesting another turn. A later `assignment wait` observes the task and leaves the original choice unchanged. Older Hosts may ignore the request. Check the assignment before relying on automatic follow-up.

For same-Host launches, omit `--permission-mode` on `agent create` or `agent delegate`, or omit both `permissionMode` and `permission` on an `assignment apply` node, to use the target workspace’s saved defaults. The Cautious, Smooth daily and Full autopilot presets start at `ask`, `auto` and `full` respectively. Explicit `auto` remains a choice. Caller limits, read-only roles, Host policy and native support still apply. An outstanding Full access confirmation reduces an implicit request to `ask` or a supported lower mode. Cross-Host delegation retains its capped `auto` fallback.

Older CLIs that send `auto` explicitly keep that behavior. Older Hosts can reject an omitted creation mode or default delegated and batch work to `auto`. Specify a supported mode for mixed versions. The CLI does not retry a rejection with a different mode.

Unknown options now fail with exit code 2. Use `library target --global` to request a global change outside a bound workspace. Give `agent reports` one ID per invocation or use a coordination filter. Read `skills get <name>` for the entry alone, `--ref <file.md>` for a specific reference or `--full` for the complete guide.

`ramulus context` and `ramulus agent context` show the current delegation depth. Use `ramulus graph tree --full` for the full tree. Its `--depth` option limits only the layers shown in that query.

Run `ramulus host status --json` to observe the local service. For a safe zero-interruption restart while Agents are active, run `ramulus host restart --when-idle` (or `--cancel-deferred` to cancel). For an immediate reviewed service change, run `ramulus host review <start|stop|restart>` and inspect the target. Confirm it with `ramulus host apply <review-id>`. Query progress or recover a lost acknowledgement with `ramulus host original <review-id> --json`.

These commands use the local product home's supervisor. They can inspect a separately started Host and change only an instance the supervisor owns. Explicit stop keeps automatic Desktop startup suppressed across application restarts.

The Ramulus CLI uses the Client SDK for Host operations.

| Command from the repository    | Result                                                                           |
| ------------------------------ | -------------------------------------------------------------------------------- |
| `pnpm ramulus status [--json]` | Show the selected Host and its authorized data. JSON includes the workspace IDs. |
| `pnpm ramulus agents`          | List executors and their readiness on the selected Host.                         |
| `pnpm ramulus projects`        | Show the selected Host's Project, Workspace and Agent tree.                      |
| `pnpm ramulus extensions`      | Show the selected Host's registered extensions and readiness.                    |
| `pnpm ramulus host pair`       | Generate a one-time link for a Web/H5 browser on the local Host.                 |
| `pnpm ramulus voice status`    | Show the Host's speech provider, active model, and vocabulary count.              |
| `pnpm ramulus voice terms`     | List or maintain the Host speech vocabulary.                                    |

For the local Host, set `RAMULUS_HOST_URL` to its loopback HTTP or HTTPS origin when using a custom port. Set `RAMULUS_HOME` (`~/.ramulus` by default) to the same home as the Host so the CLI can read its local token.

Nightly builds use the separate `ramulus-nightly` command, the `~/.ramulus-nightly` product home, its own `spaces/` directory and loopback port `24784`. Set `RAMULUS_HOME` to the same product home when invoking the Host and CLI so they share the local token and service state. The installed Computer command is `ramulus-computer-nightly`; its bundled executable remains `ramulus-computer`. Stable and Beta continue to use `ramulus` and `4317` and install `ramulus-computer`.

## Voice vocabulary

Use `ramulus voice terms` to inspect the vocabulary used by the selected Host. Add, remove, clear, or restore terms with `ramulus voice terms add <term> [--alias <list>] [--pronunciation <text>]`, `ramulus voice terms remove <term>`, `ramulus voice terms clear`, and `ramulus voice terms reset`. Repeat `--alias` or separate misheard phrases with commas. For example, `ramulus voice terms add WebSocket --alias "web sock" --alias "web sockets"` maps both phrases to `WebSocket`. These commands are operator-only. Pinned Agent Mode cannot read or modify Host voice settings. The vocabulary is consumed by Host speech recognition and normalization before the transcript is delivered to an Agent.

## Scheduled Plans

Use `ramulus plan forecast --workspace <id> --cadence daily --hour 9 --timezone Asia/Singapore` to preview the next three runs. The supported cadences are `hourly`, `daily`, `weekdays` and `weekly`. Use `ramulus plan run <id>` to trigger an enabled Plan immediately.

For a new Agent, `ramulus plan create` defaults to the first supported permission mode in the order `auto`, `ask`, `read-only`. Use `--permission-mode` to choose an explicit mode. Full access always requires an explicit choice. A Plan targeting an existing Agent uses that Agent's settings.

## Companion avatars

Use `ramulus companion avatar catalog` for species, colors and accessories. `avatar create look.rmcompanion --source picture.jpg` builds a local pack with subject isolation by default. Select `--frame blend` for soft edges. Use `--species otter` instead of a source for a native character. `avatar generate candidates --source look.rmcompanion` makes four local versions in a new directory. Use `avatar inspect <file> --json` to validate one without contacting a Host. Run `avatar create --help` for pupil, subject, framing and motion options.

On the owning Host, an operator or writable Companion Main turn can run `avatar optimize --frame blend --no-apply` to preview a metadata change. Replace `--no-apply` with `--backup before.rmcompanion` to save a fresh backup and apply. Verify with `avatar inspect --json`, and restore with `avatar import before.rmcompanion`. Operators can pass `--companion <id>` to target a specific Companion. The import command with `--no-apply` still uploads custom assets.

## Connect to another Host

`ramulus host capacity` shows the active count and any queued work. `ramulus host recommend` reports estimated scheduling headroom. The Host uses these estimates to rank candidates and can dispatch more tasks even when headroom reaches zero. Scripts can read the numeric fields with `--json`.

For a paired Host, pass an absolute path in the target system’s format. For example, `ramulus workspace locate 'D:\Work Trees\demo' --host studio` sends the Windows path unchanged from a macOS or Linux CLI. This also works for UNC shares. Relative paths still resolve from the local CLI working directory.

Desktop and the operator CLI use the paired connections owned by the local Host service. A Host paired in Desktop is available in `ramulus host list`. Use its alias or Host ID with `--host`.

1. On the Host machine, run `ramulus host invite` with exactly one access scope flag. Use `--full-access` for all workspaces and Host files, `--all-workspaces` for all current and future workspaces, or repeat `--workspace <id>` for specific workspaces. Pass `--capability` for each allowed action. The `register` capability requires `--full-access`. Repeat `--dispatch-workspace <id>` to allow delegated Agent runs in specific workspaces within the grant, with the `run` capability. Pass `--relay` to allow the Host's configured Relay.
2. Send the invitation to the receiving device through a private channel. On that device, run `ramulus host add studio --invite-stdin < invitation.txt`. You can also pipe it from a trusted secret manager. Pass `--name <device-name>` to identify this device in the Host's authorization list.
3. The pairing preview includes the short fingerprint shown in the Workbench and the full SHA-256 fingerprint. Review the Host identity and public key fingerprint, workspaces, permissions and connection paths. Confirm with `ramulus host add --confirm <review-id>`. If confirmation is interrupted, repeat it with the same review ID. Use `ramulus host list` to recover the original review details and ID.
4. Run `ramulus host use studio` to select the paired Host for subsequent commands. The default route policy tries LAN, Tailscale and Relay in order where authorized. To choose a specific route, use `ramulus host use studio --route <lan|tailscale|relay>`. Use `--route auto` to restore automatic selection. Pass `--host local` or `--host studio` to override selection for one command, or run `ramulus host use local` to restore the default.

`ramulus host list [--json]` shows saved connections and pending reviews on this device. `ramulus host forget studio` removes the local record and returns the default selection to the local Host if needed. To end the device's Host authorization, run `ramulus host devices [--json]` on the original Host machine, then `ramulus host revoke <grant-id>`. Device authorization and local service commands always operate on the local Host.

The local Host stores the original pairing request and completed credentials in its encrypted vault. The CLI keeps only its default Host ID in its local preferences. Use `ramulus host device-permissions <id> --capability <cap>` on the issuing Host to update the capability list, or `--clear-dispatch` to remove Agent dispatch from the existing grant. Invite output contains a one-time secret. [Host device access](../host/README.md#device-access)

For a paired Host authorized for Agent delegation, create a local coordinator with `ramulus agent create --profile coordinator --allow-peer <host-id>` and the usual workspace, executor and prompt. The Agent can use `ramulus agent delegate --target-host <host-id> --workspace <workspace-id>` with its task objective and title.

On the computer running the Host, use `ramulus host devices --json` to find the paired device. `ramulus host device-permissions <id> --host-maintenance on` enables [Web maintenance](../../docs/en/architecture/host-continuity.md#web-host-maintenance) for a full-scope administrator. Use `off` to remove it. The flag alone preserves the existing capabilities. Update older Hosts locally before using this option.

## Computer input

Run `ramulus computer targets --json`, verify the app and window ID, then use `ramulus computer session open <targetId> --lifecycle task --isolation background_only --json`. Use the returned ID for inspection, handoff and cleanup. A missing target is an error, not permission to use the primary screen.

Operators and paired devices with `computer.control` acquire control for one target with `ramulus computer control take <target> --json`. Pass the returned `sessionId` and `id` to raw input commands, for example `ramulus computer type <sessionId> --lease-id <id> --text "Hello"`. Release control with `ramulus computer control release <sessionId> --lease-id <id>`. Agents can continue to use raw input commands without a lease ID, with acquisition subject to their Host grant.

Linux background input depends on the target application's supported input route. Use `ramulus terminal` for shell commands when a terminal emulator refuses background GUI input.

## Screen recording

On macOS, check `ramulus computer status --json` for `data.capabilities.targetedRecording`. Choose the exact ID from `ramulus computer targets --json` or use an existing session. Targets include `primary`, `display:<id>` for another connected display, and `window:<id>`.

```sh
ramulus computer record start display:2 --fps 60 --quality high --output /path/to/demo.mp4 --json
ramulus computer record stop <sessionId> --json
```

Replace `display:2` with the selected ID and stop with the start result's `data.sessionId`. Use the stop result's `data.path` for the finalized video. Defaults are 30 FPS, `standard` quality and `h264`. Try `--fps 120 --quality high --codec hevc` for a high-refresh source with HEVC playback support. Check `data.video.averageFps` for measured cadence. Static content generates fewer frames.

## Manage Agent software, accounts and Host Vault

Agent software and account/vault commands work on `--host local` (via the loopback `Ramulus-Host` operator token) and on paired remote Hosts whose device grant includes `manage_software` or `manage_auth`.

- `pnpm ramulus agents` / `pnpm ramulus agents refresh [executor]`: list or re-probe executors and their native provenance/auth status. A targeted refresh uses the SDK timeout and reports a failed native probe as a command failure.
- `pnpm ramulus agents software`: inspect installation provenance, installed vs latest version, and active software phase.
- `pnpm ramulus agents check [executor]`: check official releases for one executor or all executors in batch.
- `pnpm ramulus agents install <executor> [version]` / `update [executor] [version]` / `rollback <executor> [version]` / `uninstall <executor>` / `cancel <executor>`: run native-global-first or managed software lifecycle actions.
- `pnpm ramulus agents accounts [executor] [--json]` / `login <executor> [--method <id>] [--profile <id>] [--secret-stdin]` / `logout <executor> [provider]` / `profiles [executor]`: inspect accounts & rate limits, start unified login flows, sign out, or list isolated profiles.
- `pnpm ramulus agents custom-list [--json]` / `custom-add <id> --command <cmd> [--name <name>] [--args ...] [--env K=V] [--icon <slug>] [--isolate-home]` / `custom-test <command> [--args ...]` / `custom-remove <id>`: register, live-test (`initialize` handshake), list, or remove Custom ACP executors on the selected Host.
- `pnpm ramulus agents registry [query] [--refresh] [--json]` / `registry-install <registryId> [--channel binary|npx|uvx] [--id <customId>] [--overwrite]`: browse the official ACP Registry catalog and install verified binary, `npx`, or `uvx` ACP Agents in one command.
- `pnpm ramulus vault status|list|add --label <name> --provider <provider> --secret-stdin|verify <id>|remove <id> [--force]`: inspect SecretVault protection level and local discovered AI services, add secrets safely via stdin, verify stored credentials live, or remove credentials (with 409 reference protection unless `--force`; plaintext secrets are never printed).

Use `pnpm ramulus agents login <executor> --method magpie_gateway` with `kilo`, `factory-droid` or `minimax-code`. The default is `http://127.0.0.1:3425/v1` on the selected Host. Override it with `--base-url` for another loopback listener. With this method, `--secret-stdin` supplies a gateway key for Kilo or the Factory account key for Droid. Droid and MiniMax require a keyless local gateway. Run `pnpm ramulus agents refresh <executor>` to reload the catalog. A saved gateway can still require `droid` sign-in. Use `pnpm ramulus agents logout <executor> magpie` to disconnect the default gateway and retain both the native login and the Vault entry.

## WYSIWYG Native Library management

Operators can manage local native agent configurations directly through `ramulus library`:

- **MCP servers & Router**: `ramulus library mcp add <name> (--url <url> | --command <cmd> [--args '...']) [--agents claude,codex] [--local-only] [--direct]`, `mcp show <name>`, `mcp off <name> [--here]`, `mcp on <name>`, `mcp local <name> [--clear]`, `mcp here <name> (--command <cmd> | --clear)`, `mcp router [--on|--off|--connect|--code-mode|--all-tools]`.
- **Skills**: `ramulus library skill hand-over <executor> <name>`, `skill rm-gone`, `skill where [--shared|--agents]`, `skill how [--link|--copy]`, `skill auto-update [--on|--off]`, `remove <id> [--put-back]`.
- **Instructions, Plugins & Projects**: `ramulus library instructions set <setId>`, `plugin list|import <source>|on <name>|off <name>|update <name>|rm <name>`, `project list|export <workspaceId>|apply <workspaceId> --file <bundle.json>`.

## History and full-text search

The `history` command family (`src/commands/history.ts`) provides pure-Ramulus read-only browsing, full-text FTS5 search, transcript inspection, redacted export, and search index maintenance over `@ramulus/client`:

- `ramulus history list [--bucket all|day|yesterday|week|month|older] [--workspace <id>] [--project <id>] [--branch <name>] [--executor <id>] [--archived|--active] [--has <flag>] [--sort updated|created|turns|cost] [--limit <n>] [--cursor <c>] [--json]`
- `ramulus history search <query> [--workspace <id>] [--project <id>] [--branch <name>] [--executor <id>] [--archived|--active] [--file <path>] [--has <flag>] [--after <t>] [--before <t>] [--sort relevance|updated|created|turns|cost] [--include-aux | --no-aux] [--limit <n>] [--cursor <c>] [--json]`
- `ramulus history show <sessionKey-or-agentId> [--turn <n> | --before-turn <n>] [--limit <n>] [--json]`
- `ramulus history export <sessionKey-or-agentId> [--format markdown|json] [--no-tools] [--reasoning] [--out <file>] [--json]`
- `ramulus history status [--json]` and `ramulus history reindex [--target all|ramulus] [--json]` (`reindex` is operator-only and rejected with exit code `3` in Pinned Agent Mode; `status` is also enforced by the Host's Agent access boundaries).
- `ramulus agent search <query>` also supports `--archived`, `--messages` / `--content`, `--file <path>`, `--after <t>`, and `--before <t>` via the same Host FTS5 search engine.

## Unified CLI, 4-level Help & Pinned Agent Mode

Every CLI command is registered in the declarative `CommandRegistry` (`src/framework/registry.ts`) and communicates exclusively through `@ramulus/client` (zero raw `fetch()` calls).

Command families are declared in `src/command-groups.ts`. The CLI loads the requested group's handlers on demand. Root help and completions use the family metadata, and the unfiltered command catalog loads all groups.

- **4-level Help & introspection:** `ramulus --help` (`H0`), `ramulus <family> --help` (`H1`), `ramulus <family> <subcommand> --help` (`H2`), `ramulus help <topic>` (`H3`), `ramulus commands --json`, `ramulus schema <command> --json`, and `ramulus completion <zsh|bash|fish>`.
- **JSON envelope & deterministic exit codes:** `--json` emits `{ ok: true, schemaVersion: 1, command, hostId, dataEpoch, data, receipt? }` on success and `{ ok: false, schemaVersion: 1, command, error }` on error. Exit codes (`src/framework/envelope.ts`): `0` success, `1` error, `2` usage/validation, `3` auth/forbidden/pinned-mode violation, `4` not found, `5` conflict/busy/rate-limited/wait-timeout, `6` `outcome_unknown` (inspect `ramulus receipt get <commandId> --json` before retrying).
- **Locale behavior (`src/i18n.ts`):** Human-facing terminal output localizes to English (`en`, default) or Simplified Chinese (`zh-CN`) from `RAMULUS_LOCALE`, `LC_ALL`, `LC_MESSAGES`, and `LANG`. `--json`, `--quiet`, machine envelopes, error codes, exit codes, and command/flag syntax remain strictly English and deterministic regardless of locale.
- **Pinned Agent Mode.** The CLI binds to the issuing Host using its scoped Agent credential. A remote `--host`, `--hosts`, `--all-hosts` or operator-only command returns exit code `3`. Authorized delegation goes through the issuing Host.
- **35 command families (+ `vault` extension):** `version`, `commands`, `schema`, `context`, `receipt`, `status`, `doctor`, `resolve`, `completion`, `skills`, `profile`, `suite`, `project` (alias `projects`), `workspace`, `worktree`, `git`, `agent`, `assignment`, `graph`, `computer`, `browser`, `genui`, `plan`, `run`, `terminal`, `library`, `executors` (alias `agents`), `extensions`, `cloud`, `host` (`capacity`, `recommend`, `peer`, `pair`, `invite`, `add`, `devices`, service controls), `usage`, `voice`, `companion`, `spec`, and `history`, plus the `vault` extension (`src/commands/auth-vault-software.ts`, alongside `agents`/`executors` software and account subcommands).

`ramulus agent wait` recognizes completed native subagents (`done`) and idle top-level Agents. It checks the snapshot first and opens an event stream only while the requested condition is outstanding.

- Entry: `src/main.ts`
- Workspace dependencies: `@ramulus/core`, `@ramulus/client`, `@ramulus/host-service`, `@ramulus/i18n`, `@ramulus/profile`

[Skill + CLI architecture](../../docs/en/architecture/skill-cli-system.md) · [History and full-stack search](../../docs/en/architecture/history-and-search.md) · [Source organization](../../docs/en/architecture/source-organization.md) · [Layering](../../docs/en/architecture/layering.md)

## Video Studio

Run `ramulus computer studio --workspace <id> --input request.json --json`. Inspect the request shape offline with `ramulus schema computer studio --json`. Use `{"action":"get","id":"<project-id>"}` for a known project. Use `list` only when project discovery is needed. Use `import` with a workspace-relative screen path or `scan` to process completed manifests under `Video Studio/Inbox`. The [Studio skill](../../builtins/skills/ramulus-video-studio/SKILL.md) includes edit and batch examples. Rendering requires FFmpeg and FFprobe on the Host PATH. A processing response means that the job was queued. Read the final status and warnings before using the file.

For `get` and `list`, `--workspace` also accepts `current` or a unique `branch:<name>`. Use the assigned workspace or an exact workspace ID for writes. Text shows a summary by default. When the schema advertises `summaryVersion: 2`, use `--json --output-version 2` for status checks. `list` returns `data.items` with `scope`, `total`, `truncated` and `omittedAttention`. It shows up to ten projects by default, prioritizing failed projects and those awaiting review. Only `list` accepts `--limit`. Other actions return `data.projects` with status, duration, counts and available outputs. `scan` retains all newly imported IDs and `data.scan` counts. Plain `--json` preserves full data by default. Always use `get` with `--full --json` before editing to retrieve takes, speech and the complete timeline even when `RAMULUS_CLI_OUTPUT_VERSION=2`.

Specify the action only in `--input`. Extra positional arguments and repeated `--input`, `--workspace`, `--host` or `--limit` options fail before contacting the Host. Summaries show export paths only for `complete` or `review` projects. A full read may still contain an earlier export during a new analysis. Check the current status and revision before sharing a file.

Use Studio for requested edits and explicit Studio assignments. Read-only Agents may inspect projects. Writable workspace Agents can import, analyze, save and render authorized media. Recording controls require a local operator. Agents cannot set `agentId`. Companion and Spec-fenced sessions cannot call Studio.
