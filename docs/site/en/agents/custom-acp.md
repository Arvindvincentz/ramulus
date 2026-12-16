---
title: Custom ACP Agents & ACP Registry
description: Install verified agents from the official ACP Registry or connect any custom local Agent Client Protocol (ACP v1) executable.
section: agents
order: 2
---

# Custom ACP Agents & ACP Registry

[简体中文](../../zh-CN/agents/custom-acp.md)

Beyond the 21 built-in adapters, Ramulus implements the full **Agent Client Protocol (ACP v1)** specification so you can connect any compatible open-source, internal, or experimental coding Agent in seconds.

## Installing from the Official ACP Registry

Ramulus connects directly to the official ACP Registry (`https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json`) with HTTPS-only transport, bounded redirect/size limits, private-IP SSRF guards, fail-closed SHA-256 verification, and zip-slip / realpath extraction containment.

Binary downloads require an upstream SHA-256. With `custom-add --isolate-home`, you can create separate HOME and XDG profiles for the command. Existing custom definitions keep priority over built-in adapters with the same ID.

You can browse and install verified Agents in **Settings › Agents › ACP Registry** or via CLI:

```sh
# Search the official ACP Registry catalog
pnpm ramulus agents registry "code"

# Force refresh catalog metadata
pnpm ramulus agents registry --refresh

# Install an agent via verified binary, npx, or uvx
pnpm ramulus agents registry-install <registryId> --channel binary
pnpm ramulus agents registry-install <registryId> --channel npx --id my-acp-agent
```

Registry entries that correspond to one of Ramulus's 21 built-in first-class adapters automatically map to the richer native adapter instead of creating a duplicate generic entry.

## Registering a Custom Local ACP Agent

If you built an internal ACP server or want to test a local CLI build, test the ACP `initialize` handshake first (prompt-free, zero shell interpolation via `shell: false`) and then register it:

```sh
# 1. Verify the ACP initialize handshake without starting a session
pnpm ramulus agents custom-test /usr/local/bin/my-agent --args "--acp"

# 2. Register the custom ACP executor on the selected Host
pnpm ramulus agents custom-add my-agent \
  --name "My Internal Agent" \
  --command /usr/local/bin/my-agent \
  --args "--acp" \
  --env "MY_AGENT_MODE=strict"

# 3. List or remove custom ACP executors
pnpm ramulus agents custom-list --json
pnpm ramulus agents custom-remove my-agent
```

Once registered, Custom ACP Agents automatically gain:

- Isolated model & reasoning-effort discovery (with background pre-warming cached in `executor-cache.json`)
- Native ACP permission prompts, tool call streaming, and MCP server forwarding
- Native `fork` support whenever the server advertises `sessionCapabilities.fork`
- Full `ramulus-env` built-in Skill awareness (plus compact post-compaction reminders on `compaction_update`)

## Binary Path Overrides

For any built-in executor, set `RAMULUS_AGENT_<ID>_BIN` before launching the Host to test a custom or nightly build without altering your system `PATH`:

```sh
RAMULUS_AGENT_CODEX_BIN=/opt/codex-nightly/bin/codex pnpm host
```
