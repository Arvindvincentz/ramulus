---
title: Introduction to Ramulus
description: Connect every device—phone, tablet, desktop, cloud servers, and multi-Host setups—with Codex, Claude Code, Antigravity, Pi, Oh My Pi (omp), and 18+ coding Agents through one unified UI and one Host contract.
section: getting-started
order: 1
---

# Introduction to Ramulus

[简体中文](../zh-CN/index.md)

**Ramulus** is built from day one to branch out like a *ramulus*—connecting **every device you use** (phone, tablet, laptop, desktop workstation, self-hosted cloud servers, multiple Hosts, and upcoming official hosted machines) with **every coding Agent you trust** through **one responsive multi-device UI** and **one authoritative Host contract**.

Open Ramulus on **Desktop (macOS / Windows / Linux)**, **iOS & Android**, **H5 / Web / PWA**, **CLI**, or launch the cloud-hosted zero-install PWA **[`ramulus.app`](https://ramulus.app)** instantly in any browser.

## What makes Ramulus different

- **Connect every Agent natively—zero lock-in** — First-class, low-intrusion adapters for **18+ external coding Agents**, including **Codex, Claude Code, Antigravity, Pi, Oh My Pi (omp), OpenCode, Gemini CLI, Kimi Code, GitHub Copilot CLI**, and more, plus **Custom ACP Agents** and the official **ACP Registry**. Your existing logins, prompt caches, thinking modes, and native approvals stay intact without mutating `~/.claude` or `~/.codex`.
- **One unified UI, truly equal across screens** — Desktop, Tablet, Phone, Web/H5/PWA (`ramulus.app`), and CLI share the exact same Host and `@ramulus/client` SDK. Desktop gives you the full-featured control room, while your phone or browser isn't a stripped-down remote—you can **approve permissions, browse workspace files, render rich previews (code, Markdown, docs, HTML/React), interact with sandboxed GenUI cards, review full Git diffs, and dispatch orchestration Agents** anywhere.
- **Recursive Agent orchestration, automation & full visibility** — Organize parallel work by `Project → Workspace / Worktree → Agent`, spawn recursive child Agents and DAG dependencies visualized live in the **Coordination Graph**, fork contexts natively or across executors, delegate across peer Hosts, and run unattended **Plans** and webhooks—keeping every tool call, approval, diff, and run trace clearly visible.
- **Crafted UI/UX & Generative UI (GenUI) exploration** — Alabaster Light and Obsidian Dark appearances, 6 calibrated OKLCH palettes, responsive desktop/tablet/mobile choreography, and inline sandboxed **Generative UI (`GenUI`)** interactive cards so Agents can present charts, comparisons, and decision forms right inside conversations.
- **Built-in Browser & Computer execution surfaces** — Automate and inspect web apps with **Ramulus Browser** (`@eN` snapshots, Co-Pilot, mobile handoff) and drive native desktop apps on virtual HiDPI displays with the MIT-licensed Rust **Ramulus Computer** driver.
- **Fast E2EE multi-Client × multi-Host today, Cloud scheduling ahead** — Your code, SQLite state (`host.db`), and OS Keychain `SecretVault` stay on your hardware. Connect multiple clients to multiple Hosts today over **LAN (Bonjour)**, **Tailscale**, or a one-command self-hosted **Noise E2EE Relay** (zero plaintext at the relay).

## Choose your path

| What you want to do | Start here |
| --- | --- |
| Try the interface right now with zero install | [Launch instant PWA (`ramulus.app`)](https://ramulus.app) |
| Download Ramulus or run it with npm or from source | [Quick Start](getting-started/quickstart.md) |
| Understand Host, Project, Workspace, Worktree & Agent | [Core Concepts & Work Model](getting-started/work-model.md) |
| Connect Codex, Claude Code, Antigravity, Pi, omp or Custom ACP | [18+ Built-in External Agents](agents/overview.md) |
| Run parallel agents across stacked Git worktrees | [Workbench & Git Worktrees](guides/workbench-and-worktrees.md) |
| Coordinate recursive multi-agent DAGs, forks & visibility | [Multi-Agent Orchestration](guides/orchestration.md) |
| Connect phone, tablet & multiple Hosts (self-host today + Cloud roadmap) | [Multi-Host & Self-Hosted Relay](guides/multi-host-and-relay.md) |
| Explore themes, palettes, layout craft & personalization | [Appearance & Personalization](guides/appearance-and-personalization.md) |
| Inspect 33 CLI command families, exit codes & Pinned Agent Mode | [CLI Reference](reference/cli.md) |
| Review authorization redlines and encryption guarantees | [Security, Permissions & Privacy](reference/security-and-privacy.md) |

## Open Source Today · Ramulus Cloud Ahead

Ramulus Core is open source on [GitHub (`ramulus-ai/ramulus`)](https://github.com/ramulus-ai/ramulus) under **Apache License 2.0** (with `native/computer/` licensed under **MIT**, forked from [`trycua/cua`](https://github.com/trycua/cua)). You can self-host multi-Client × multi-Host connectivity right now, try the hosted instant PWA at [ramulus.app](https://ramulus.app), or visit [Ramulus Cloud](https://ramulus.dev/cloud/) to explore zero-ops global E2EE relays, official mobile push, E2EE sync, and planned cloud scheduling & always-on hosted Hosts.
