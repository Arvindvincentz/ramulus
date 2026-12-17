---
title: CLI Reference & Automation Contract
description: Complete overview of Ramulus's 34 CLI command families, JSON envelope, deterministic exit codes 0-6, Pinned Agent Mode, and ramulus:// URIs.
section: reference
order: 1
---

# CLI Reference & Automation Contract

[简体中文](../../zh-CN/reference/cli.md)

The **`ramulus` CLI** (`@ramulus/cli`) is a first-class client over `@ramulus/client`—using the exact same Host HTTP/SSE contract as Desktop, Mobile, and Web/H5. It supports both localized human terminal output (`en` / `zh-CN`) and strictly deterministic English JSON envelopes for scripting and Agent self-orchestration.

## Start with a summary

```sh
ramulus status
ramulus worktree ps --since 1d
ramulus agent list --workspace current --limit 5
ramulus agent delegate --help --full
```

`worktree ps` shows up to ten worktrees in one repository on the selected Host. The time filter uses workspace creation and unarchived Agent updates, retaining active work and pending attention. Use `--workspace branch:main` with `agent list` or `worktree ps` for a unique match. Choose a remote workspace explicitly.

Use text for quick checks and `--full` for details. Scripts keep the original `--json` result by default. Commands advertising `summaryVersion: 2` support `--json --output-version 2` or the process variable `RAMULUS_CLI_OUTPUT_VERSION=2`. Check for `viewVersion: 2` before consuming a summary. Check `total`, `truncated` and `omittedAttention` on summary lists. Use `--full --json` for all fields and the original list scope when no limit was specified. Files, patches and exports retain their original format.

Keep the original command ID after a write. Never repeat a write to change its output format. See [following a task](../guides/orchestration.md) for the different IDs.

### Compatibility notes

Use `ramulus commands agent --json` to check available views. In a bound session, `ramulus agent delegate "Review the changes" --permission-mode read-only --wait` inherits the workspace and parent. Pass `--executor` when there is no parent. If a Suite requires a role, include `--profile`. Inline waiting requires a version that advertises it. For scripts, `--output-version 1` overrides a process-wide summary preference. Use `-q` for IDs on supported lists. Check the scope before using those IDs in a pipeline.

Unknown options now fail with exit code 2. Use `library target --global` to request a global change outside a bound workspace. Give `agent reports` one ID per invocation or use a coordination filter. Read `skills get <name>` for the entry alone, `--ref <file.md>` for a specific reference or `--full` for the complete guide.

## Using the npm launcher

After [installing Ramulus](../getting-started/quickstart.md#npm), use `ramulus-ai cli` in place of `ramulus` in the examples below. The npm package named `ramulus` belongs to a different project.

```sh
npm install -g --ignore-scripts ramulus-ai
```

Run the first command in one terminal and the other two in a second terminal. Keep pairing links private.

```sh
ramulus-ai serve
ramulus-ai cli --help
ramulus-ai project list --json
```

### Developer packages

- Local automation · [`@ramulus-ai/sdk`](https://github.com/ramulus-ai/ramulus/blob/main/scripts/npm/developer/sdk/README.md)
- Self-hosting · [`@ramulus-ai/relay`](https://github.com/ramulus-ai/ramulus/blob/main/scripts/npm/developer/relay/README.md)
- Custom ACP Agents · [`@ramulus-ai/create-plugin`](https://github.com/ramulus-ai/ramulus/blob/main/scripts/npm/developer/create-plugin/README.md) · [`@ramulus-ai/plugin-sdk`](https://github.com/ramulus-ai/ramulus/blob/main/scripts/npm/developer/plugin-sdk/README.md)

## Four-Level Help & Self-Discovery

Use the installed CLI to check the exact command before relying on a version-specific flag.

```sh
ramulus --help                         # H0: Top-level command families
ramulus <family> --help                # H1: Subcommands in a family
ramulus <family> <subcommand> --help   # H2: Flags, types, and examples
ramulus help <topic>                   # H3: Built-in concept guides
ramulus commands --json                # Full machine-readable command catalog
ramulus schema <command> --json        # Exact JSON Schema for one command
ramulus completion <zsh|bash|fish>     # Shell tab-completion scripts
```

## Command Families (34 Families + `vault`)

| Group | Command Families |
| --- | --- |
| **Core & Introspection** | `version`, `commands`, `schema`, `context`, `receipt`, `status`, `doctor`, `resolve`, `completion` |
| **Projects & Code** | `project` (`projects`), `workspace`, `worktree`, `git`, `terminal` |
| **Agents & Orchestration** | `agent`, `assignment`, `graph`, `executors` (`agents`), `extensions`, `usage` |
| **Built-in Capabilities** | `browser`, `computer`, `genui`, `plan`, `run`, `companion`, `spec`, `history` |
| **Library & Credentials** | `library`, `skills`, `profile`, `suite`, `vault` |
| **Host & Multi-Device** | `cloud`, `host` (`status`, `review`, `apply`, `restart --when-idle`, `pair`, `invite`, `add`, `use`, `list`, `devices`, `revoke`, `peer`, `capacity`, `recommend`) |

## Deterministic JSON Envelope & Exit Codes

Pass `--json` to any command for a stable machine contract:

```json
{
  "ok": true,
  "schemaVersion": 1,
  "command": "status",
  "hostId": "h-local",
  "dataEpoch": 1,
  "data": {}
}
```

| Exit Code | Meaning | Automation Guidance |
| --- | --- | --- |
| `0` | Success (including `--help` and `version`) | Proceed normally |
| `1` | Runtime, transport, or Host `5xx` error | Inspect stderr / `error.message` |
| `2` | Invalid arguments, flags, schema, or unknown command | Fix command invocation |
| `3` | Authentication failure, forbidden scope, or Pinned Agent Mode violation | **Do not retry** or attempt credential override |
| `4` | Resource not found (`404`) | Verify resource ID or Host selection |
| `5` | Conflict, rate limit, quota/fence rejection (`busy`, `workspace_busy`), or bounded wait timeout | Background work continues on timeout; inspect state before acting |
| `6` | **`outcome_unknown`** (response lost after dispatch) | **Always inspect `ramulus receipt get <command-id> --json` before retrying** |

## Pinned Agent Mode

When the Host launches an external Agent inside Ramulus, it injects `RAMULUS_AGENT_TOKEN` and prepends a private CLI shim to the child process's `PATH`. In **Pinned Agent Mode**:

- The CLI locks strictly to the issuing Host and never reads local operator tokens.
- Passing `--host`, `--hosts`, `--all-hosts`, or operator-only commands fails immediately with exit code `3`.
- Authorized cross-Host delegation routes exclusively through the issuing Host's verified `PeerHostBinding`.

## `ramulus://` URI Grammar & Environment Variables

Paste any `ramulus://` URI into Workbench (`⌘K`) or pass it to `ramulus resolve <uri>`:

- `ramulus://agent/<id>` · `ramulus://workspace/<id>` · `ramulus://project/<id>`
- `ramulus://plan/<id>` · `ramulus://spec/<id>` · `ramulus://companion/<id>`

Key environment variables:

| Variable | Purpose |
| --- | --- |
| `RAMULUS_HOME` | Product home directory (`~/.ramulus` by default) |
| `RAMULUS_HOST_URL` | Custom loopback Host origin (e.g. `http://127.0.0.1:4317`) |
| `RAMULUS_LOCALE` | Override terminal UI locale (`en` or `zh-CN`; `--json` stays English) |
| `RAMULUS_AGENT_<ID>_BIN` | Override executable path for a specific external Agent |
| `RAMULUS_RELAY_URL` | Self-hosted Relay WebSocket URL |
