---
title: Troubleshooting, FAQ & Roadmap
description: Solutions for macOS TCC permissions, Linux sandboxes, Agent PATH detection, unknown-turn receipt recovery, and Open-Core vs Ramulus Cloud FAQ.
section: reference
order: 3
---

# Troubleshooting, FAQ & Roadmap

[简体中文](../../zh-CN/reference/troubleshooting.md)

## Quick Health Check

Start any diagnosis by running the built-in system doctor in **Settings › System Doctor & Data** or from the terminal:

```sh
pnpm ramulus doctor --json
pnpm ramulus status --json
pnpm ramulus agents
```

## Common Issues & Fixes

### 1. External Agent CLI not detected or outdated

- Confirm the executable is available in your login shell (`which claude`, `which codex`, `which opencode`).
- Force a fresh discovery probe via `pnpm ramulus agents refresh`.
- If you installed a CLI in a custom location outside standard `PATH` or `~/.local/bin`, point directly to it with `RAMULUS_AGENT_<ID>_BIN=/path/to/binary`.

### 2. macOS Permissions (Accessibility, Screen Recording, Local Network)

- Open **Settings › System Permissions** in Desktop to inspect live macOS TCC permission states and jump directly to the exact System Settings pane.
- When building locally from source, run `pnpm --filter @ramulus/desktop setup:mac-cert` once before `package:local` so macOS TCC permissions and Keychain ACLs remain stable across rebuilds instead of re-prompting every time.

### 3. Linux Desktop Electron sandbox error (`zygote` / `SIGTRAP`)

- Inside minimal Linux containers or environments without Chromium user namespaces, run the standalone Host + Web/H5 workflow instead (`pnpm start:web` + `pnpm ramulus host pair`) rather than disabling Electron's sandbox.

### 4. Agent shows `unknown` state or CLI returns exit code `6`

- Exit code `6` (`outcome_unknown`) means the command was dispatched, but the response dropped before confirmation arrived.
- **Never blindly re-run** the mutating command. First inspect the original durable receipt:

```sh
pnpm ramulus receipt get <command-id> --json
```

- Once you verify what actually happened on the Host, clear the safety lock cleanly from the Workbench recovery banner or CLI.

### 5. Local `host.db` upgrades across versions

- Starting from schema baseline `v17` (currently `v27`), Host automatically creates a rolling WAL-consistent pre-migration backup (`VACUUM INTO`) before applying sequential forward migrations, with atomic rollback if any step fails. You do not need to wipe `~/.ramulus` on upgrade.

## Frequently Asked Questions

### Does Ramulus require a cloud account or subscription?

No. Ramulus Core is **Apache-2.0 open source** (with `native/computer/` under **MIT**) and runs 100% locally with your own external Agent CLIs, LAN, Tailscale, and self-hosted Docker Relay.

### What is the difference between Ramulus Core and Ramulus Cloud?

- **Ramulus Core (Free, Open Source)**: Full Desktop, Mobile, Web/H5, CLI, 18+ Agent adapters, Custom ACP, Worktrees, Orchestration, Companion, Plans, Spec, Library, Browser, Computer, local Host, and single-instance self-hosted E2EE Relay.
- **Ramulus Cloud (Upcoming Managed Service)**: Global multi-region E2EE Relay cluster (zero VPS/domain setup), official zero-config APNs/FCM push notifications, account-level automatic Host discovery & E2EE cross-device sync/backup, 24/7 Cloud Hosted Sandbox Hosts, and Enterprise SSO/RBAC/Audit controls.

### Does Ramulus store or train on my code or prompts?

Ramulus Core needs no Ramulus account or mandatory telemetry. Your selected Host stores projects and conversations. Paired devices can keep local copies. External Agents can send prompts, code, files, images and tool output to the provider you configure. Check that provider’s policy before sharing personal or confidential data. [Security, Permissions & Privacy Architecture](security-and-privacy.md)

## Downloads and support

- [GitHub Releases](https://github.com/ramulus-ai/ramulus/releases) · [Download Ramulus or run it from source](../getting-started/quickstart.md)
- [Questions and ideas](https://github.com/ramulus-ai/ramulus/discussions) · [GitHub Issues](https://github.com/ramulus-ai/ramulus/issues)
- [Report a vulnerability privately](https://github.com/ramulus-ai/ramulus/security/advisories/new) · [security@ramulus.dev](mailto:security@ramulus.dev)
