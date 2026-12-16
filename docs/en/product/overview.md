# Product overview

[简体中文](../../zh-CN/product/overview.md) · [Documentation](../index.md)

## Goal

Ramulus connects a user's devices (phones, tablets, desktops, self-hosted cloud servers, multi-Host setups, and future managed Hosts) with external coding Agents through one authoritative Host contract and one responsive multi-device Workbench UI.

- **Native Agent integration.** Connects 21+ built-in external Agents (including Codex, Claude Code, Antigravity, Pi, Oh My Pi, OpenCode, Gemini CLI, and more) plus Custom ACP Agents through each CLI's own protocol, preserving native permissions, questions, plans, sessions, and caches. [Native capabilities](../architecture/native-capabilities.md)
- **Recursive orchestration, automation, and visibility.** Coordinates work across Agents and Hosts via Project → Workspace / Worktree → Agent, recursive child delegation, DAG dependencies, Coordination Graph visibility, cross-executor forks, unattended Plans/webhooks, and built-in Browser / Computer execution surfaces. [Work model](work-model.md) · [Skill + CLI & orchestration](../architecture/skill-cli-system.md)
- **Unified multi-device UI/UX and Generative UI.** Desktop, Tablet, Mobile (iOS/Android), Web/H5/PWA (including the hosted zero-install PWA at `ramulus.app`), and CLI share one Host and Client SDK contract—delivering near-equal capabilities across viewports (approvals, file inspection, rich rendering, Git diffs, orchestration dispatch, and sandboxed inline GenUI cards). [Clients](../architecture/clients.md)
- **Direct-first encrypted multi-Host connectivity.** Supports LAN, Tailscale, and self-hosted Noise E2EE Relay today for multi-Client × multi-Host operation, with optional managed Cloud connectivity and planned cloud scheduling layered strictly on top without locking local use.

## Phases

[Phase 1](phase-1.md) delivers native Agent integration, the shared multi-device Workbench (shell, responsive layouts, all destinations as tabs, and GenUI cards), recursive orchestration with graph visibility, automation surfaces, and multi-Host E2EE connectivity.
