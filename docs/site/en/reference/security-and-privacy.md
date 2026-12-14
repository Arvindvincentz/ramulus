---
title: Security, Permissions & Privacy Architecture
description: How Ramulus enforces local-first data ownership, actor isolation, read-only redlines, OS Keychain SecretVault, and Noise end-to-end encrypted relays.
section: reference
order: 2
---

# Security, Permissions & Privacy Architecture

[简体中文](../../zh-CN/reference/security-and-privacy.md)

Because Ramulus coordinates local repositories, terminals, AI Agents, browsers, and native desktop control, security is designed at the **Host boundary** rather than left to UI prompts or LLM instructions.

## Core Privacy Commitments

1. Ramulus Core needs no Ramulus account or mandatory telemetry. Your selected Host stores projects and conversations. Paired devices can keep local copies. External Agents can send prompts, code, files, images and tool output to the provider you configure. Check that provider’s policy before sharing personal or confidential data.
2. **Zero uninvited home-directory mutation**: Built-in Skills (`ramulus-env`), user Library staging, and isolated discovery probes live inside Host-private directories (`<RAMULUS_HOME>/...`). Ramulus never modifies `~/.claude`, `~/.codex`, `~/.agents`, or your Git repos unless you explicitly opt into Native Sync or run a Git action.
3. **End-to-end encrypted remote access**: When connecting through a self-hosted Relay (`@ramulus/relay`), all HTTP requests, SSE streams, tokens, and media frames are wrapped in **Noise protocol** encryption verified against the Host's pinned **Ed25519** public key. Even a compromised Relay cannot decrypt traffic.
4. Cloud features, where available, process account and device IDs, sign-in email, linked Hosts and usage. Relays see connection metadata. Encrypted sync and shares store ciphertext. A hosted Host can process work in plaintext. Anyone with a complete share link can read and save a copy. Voice input can reach the selected Host or system speech service. If enabled, push sends device tokens and preferences to connected Hosts. A gateway and APNs or FCM can process tokens and limited notification data. Turn off push in settings.

## Actor Model & Minimal Hard-Redline Interception

Every request arriving at the Host is authenticated as one of five explicit actors:

- **`local-operator`**: Local loopback token owned by the human operator on the Host machine.
- **`browser`**: Paired Web/H5 session with step-up elevation for privileged changes.
- **`device`**: Remote paired Desktop, Mobile, or CLI holding a scoped `DeviceGrant` (workspace allowlist + explicit capability flags).
- **`agent`**: Session-bound `Ramulus-Agent` token whose live rights derive directly from the Agent record (`permissionMode`, `allowedPeerHostIds`, and optional `scopeFence`).
- **`companion_turn`**: Dedicated low-trust Companion execution principal with untrusted-content isolation and strictly single-Companion private memory (never shared across Companions or Workbench Agents, with secret scanning before persistence).

Skills supply guidance and **grant zero permissions**. Regardless of what an LLM asks the CLI to do, the Host enforces hard redlines:

- **Human-only control plane**: Answering native Agent permission prompts (`agent.answer`), Hook & Schedule execution governance, Library settings & Native Sync, Knowledge promotion / Spec approval, `project.delete`, Computer `emergencyStop` / handoff resume / safety settings, and Host Vault / Peer / Device administration can **never** be called by an Agent token.
- **Hard `read-only` enforcement**: In `read-only` mode, the Host blocks all mutating APIs, terminals, worktree mutations, and child spawns in addition to passing each external Agent's strictest read-only flag.
- **Delegation depth and permissions** A child’s `permissionMode` and `allowedPeerHostIds` stay within the permissions and Peer Hosts granted to its parent.
- **Process & sandbox containment**: Electron main/preload bridges verify main-frame origin; embedded Browser guests run in isolated partitions without Node; GenUI iframes run under `ramulus-sandbox://frame/<token>` with `connect-src 'none'; object-src 'none'; frame-src 'none'`; CLI runners avoid shell interpolation (`shell: false`).

## Secret Protection & Redaction

- Master encryption keys for `SecretVault` live in your OS Keychain (`dev.ramulus.host.vault`).
- Registered secret values are scrubbed automatically from logs, command error details, exported transcripts, History search indexing, and redacted mobile push payloads.

## Reporting a Security Vulnerability

**Do not report vulnerabilities in public issues or discussions.**

- [Report a vulnerability privately](https://github.com/ramulus-ai/ramulus/security/advisories/new) · [security@ramulus.dev](mailto:security@ramulus.dev)
- Include the affected version, steps to reproduce and impact.
- We aim to acknowledge private reports within **72 hours** and coordinate responsible disclosure.
