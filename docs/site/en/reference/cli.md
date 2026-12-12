---
title: CLI Reference & Automation Contract
description: Complete overview of Ramulus's 33 CLI command families, JSON envelope, deterministic exit codes 0-6, Pinned Agent Mode, and ramulus:// URIs.
section: reference
order: 1
---

# CLI Reference & Automation Contract

[简体中文](../../zh-CN/reference/cli.md)

The **`ramulus` CLI** (`@ramulus/cli`) is a first-class client over `@ramulus/client`—using the exact same Host HTTP/SSE contract as Desktop, Mobile, and Web/H5. It supports both localized human terminal output (`en` / `zh-CN`) and strictly deterministic English JSON envelopes for scripting and Agent self-orchestration.

## Using the npm launcher

After [installing Ramulus](../getting-started/quickstart.md#npm), use `ramulus-ai cli` in place of `ramulus` in the examples below. The npm package named `ramulus` belongs to a different project.

```sh
npm install -g --ignore-scripts https://github.com/ramulus-ai/ramulus/releases/download/npm-v0.1.0-beta.2/ramulus-ai-0.1.0-beta.2.tgz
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

Never guess flags—every command is declaratively registered and introspectable:

```sh
ramulus --help                         # H0: Top-level command families
ramulus <family> --help                # H1: Subcommands in a family
ramulus <family> <subcommand> --help   # H2: Flags, types, and examples
ramulus help <topic>                   # H3: Built-in concept guides
ramulus commands --json                # Full machine-readable command catalog
ramulus schema <command> --json        # Exact JSON Schema for one command
ramulus completion <zsh|bash|fish>     # Shell tab-completion scripts
```

## Command Families (33 Families + `vault`)

| Group | Command Families |
| --- | --- |
| **Core & Introspection** | `version`, `commands`, `schema`, `context`, `receipt`, `status`, `doctor`, `resolve`, `completion` |
| **Projects & Code** | `project` (`projects`), `workspace`, `worktree`, `git`, `terminal` |
| **Agents & Orchestration** | `agent`, `assignment`, `graph`, `executors` (`agents`), `extensions`, `usage` |
| **Built-in Capabilities** | `browser`, `computer`, `genui`, `plan`, `run`, `pet`, `spec`, `history` |
| **Library & Credentials** | `library`, `skills`, `profile`, `suite`, `vault` |
| **Host & Multi-Device** | `host` (`status`, `review`, `apply`, `restart --when-idle`, `pair`, `invite`, `add`, `use`, `list`, `devices`, `revoke`, `peer`, `capacity`, `recommend`) |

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
- `ramulus://plan/<id>` · `ramulus://spec/<id>` · `ramulus://pet/<id>`

Key environment variables:

| Variable | Purpose |
| --- | --- |
| `RAMULUS_HOME` | Product home directory (`~/.ramulus` by default) |
| `RAMULUS_HOST_URL` | Custom loopback Host origin (e.g. `http://127.0.0.1:4317`) |
| `RAMULUS_LOCALE` | Override terminal UI locale (`en` or `zh-CN`; `--json` stays English) |
| `RAMULUS_AGENT_<ID>_BIN` | Override executable path for a specific external Agent |
| `RAMULUS_RELAY_URL` | Self-hosted Relay WebSocket URL |
