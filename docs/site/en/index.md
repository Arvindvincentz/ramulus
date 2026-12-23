---
title: Introduction to Ramulus
description: "Ramulus is an open-source workbench for managing coding agents, workspaces and Git worktrees across devices."
section: getting-started
order: 1
---

# Introduction to Ramulus

[简体中文](../zh-CN/index.md)

## Can I run coding agents from my phone?

Yes. Pair your phone with the computer running Ramulus Host. You can [assign work in parallel](guides/orchestration.md) to [Codex and Claude Code](agents/overview.md) in separate Git worktrees, review the diffs on your phone and approve a command.

## Where does my code run?

The Host computer runs the agent CLIs and terminals. Keep it awake and connected. An agent may send prompts, code and tool output to its [configured model provider](reference/security-and-privacy.md).

## How do I get started?

Start with [npm and a local PWA](getting-started/quickstart.md#npm), open [ramulus.app](https://ramulus.app) to connect a computer, or download Desktop.

## Workbench features

- **Orchestration** — Agents can delegate recursively across workspaces. The Orchestration graph schedules tasks by dependency. Independent branches can run in parallel.
- **Project tree** — The left sidebar groups workspaces and Git worktrees by project. Each agent lists its child agents, browser sessions and terminals.
- **Split panes** — Conversations, diffs and test output can stay open together. Phones support two panes, stacked in portrait or side by side in wide landscape.
- **Native integrations** — Ramulus uses the CLIs and protocols of 21+ agents, including Codex, Claude Code and Gemini CLI. Existing accounts and approvals still apply.
- **Extension scope** — Built-in skills load from private session directories by default. Skills, MCP servers and instructions can be assigned to individual agents and workspaces.
- **Native Sync** — Enabled by default, it writes managed entries to native configuration files. Assignment previews, conflict checks, backups and a switch to disable sync are available.
- **Browser and Computer Use** — Agents can inspect web pages and operate authorized desktop windows. You can take over a session.
- **Generative UI (GenUI)** — Sandboxed cards display interactive charts, comparisons and forms in the conversation.

## Choose your path

| What you want to do | Start here |
| --- | --- |
| Try the interface right now with zero install | [Launch instant PWA (`ramulus.app`)](https://ramulus.app) |
| Download Ramulus or run it with npm or from source | [Quick Start](getting-started/quickstart.md) |
| Understand Host, Project, Workspace, Worktree & Agent | [Core Concepts & Work Model](getting-started/work-model.md) |
| Connect Codex, Claude Code, Antigravity, Pi, omp or Custom ACP | [21+ Built-in External Agents](agents/overview.md) |
| Run parallel agents across stacked Git worktrees | [Workbench & Git Worktrees](guides/workbench-and-worktrees.md) |
| Coordinate recursive multi-agent DAGs, forks & visibility | [Multi-Agent Orchestration](guides/orchestration.md) |
| Connect phone, tablet & multiple Hosts (self-host today + Cloud roadmap) | [Multi-Host & Self-Hosted Relay](guides/multi-host-and-relay.md) |
| Explore themes, palettes, layout craft & personalization | [Appearance & Personalization](guides/appearance-and-personalization.md) |
| Inspect 33 CLI command families, exit codes & Pinned Agent Mode | [CLI Reference](reference/cli.md) |
| Review authorization redlines and encryption guarantees | [Security, Permissions & Privacy](reference/security-and-privacy.md) |

## Open source and self-hosting

The entire Ramulus stack is open source on [GitHub](https://github.com/ramulus-ai/ramulus). The Host, clients and relay use [Apache 2.0](https://github.com/ramulus-ai/ramulus/blob/main/LICENSE). The native Computer driver is an [MIT](https://github.com/ramulus-ai/ramulus/blob/main/native/computer/LICENSE.md)-licensed fork of [Cua](https://github.com/trycua/cua). Connect your machines over LAN, Tailscale or a self-hosted end-to-end encrypted relay.
