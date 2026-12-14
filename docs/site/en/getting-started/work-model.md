---
title: Core Concepts & Work Model
description: Understand Ramulus's Host → Project → Workspace / Worktree → Agent hierarchy, lifecycle states, and local-first transaction authority.
section: getting-started
order: 3
---

# Core Concepts & Work Model

[简体中文](../../zh-CN/getting-started/work-model.md)

Every workflow in Ramulus—whether started from Desktop, Mobile, Web/H5, CLI, or a scheduled Plan—follows one clean ownership model:

```text
Host (local or remote machine)
└── Project (logical group, optionally cross-Host CompositeProject)
    └── Workspace (one real directory or Git Worktree on one Host)
        └── Agent (one continuing conversation & native session)
            └── Child Agent (delegated sub-task in the same or peered Workspace)
```

## The Five Core Entities

| Entity | Ownership & Lifetime | What it represents |
| --- | --- | --- |
| **Host** | One machine (`~/.ramulus` by default) | The authoritative local service (`@ramulus/host`) owning SQLite state (`host.db`), `SecretVault`, Agent processes, terminals, Plans scheduler, Browser, and Computer drivers. Every resource carries source-qualified identity `(hostId, dataEpoch, id)`. |
| **Project** | Logical container | Groups related Workspaces—such as a repository's primary checkout plus its active Worktrees, or multiple microservices. A built-in personal Project holds your Home workspace and your Companion's workspace. |
| **Workspace** | Bound to exactly one Host & directory | A real directory on disk (plain folder, Git repository, or stacked Git Worktree). A directory is registered once; reopening it jumps to the existing Workspace. You can move a Workspace between Projects without losing files or Agent history. |
| **Agent** | Bound to one Workspace for life | A continuing conversation backed by an external Agent adapter (`codex`, `claude`, `opencode`, `agy`, etc.). New-Agent drafts remain local until the first message is submitted. |
| **Run & Plan** | Owned by the Workspace's Host | Durable execution records for both interactive turns and scheduled automations. Plans continue triggering on schedule even when the Desktop or Mobile UI is closed. |

## Agent Lifecycle States & Attention Badges

Ramulus surfaces execution status honestly rather than flattening everything into a spinner:

- **Active states**: `pending` (admitted, starting), `running` (streaming output or tool calls), `waiting` (blocked on a child Agent, permission approval, or user question).
- **Settled states**: `idle` (ready for the next turn), `done` (explicitly completed subagent/task), `paused`, `interrupted`, `failed`.
- **Safety state — `unknown`**: Shown when a crash, restart, or lost network response prevents the Host from confirming whether an external dispatch completed. Ramulus never silently replays ambiguous side effects; instead it displays the command ID and recovery evidence so you can inspect and explicitly clear the lock.
- **Attention badges**: `approval` (native permission prompt awaiting your decision), `question` (Agent asked a structured question), `failure` (turn error), and `review` (completed work ready for inspection).

## Local-First Clients Under Host Authority

1. **Instant local rendering** — Preferences, UI layout, drafts, and IndexedDB projections stay local so Desktop, Mobile, and Web/H5 render immediately on launch and remain readable during brief disconnects.
2. **Host owns committed truth** — Every write goes through an idempotent Host command with a client-generated `commandId` and a durable receipt stored inside SQLite transactions. If a response drops mid-flight, the client recovers the exact original outcome via `ramulus receipt get <commandId>` instead of duplicating work.
3. **Desktop UI ≠ Host process** — Closing the Desktop window leaves the managed Host running so long-running Agents, scheduled Plans, and paired mobile connections stay alive. Use **Settings › Host** or `ramulus host restart --when-idle` for safe zero-interruption maintenance.

## Branching Your Work: Child Agents vs Forks

- **Child Agent** (`delegation` / subagent): Created to solve a scoped sub-task in parallel (optionally in a sibling Worktree or on an authorized peer Host). Reports structured results back to its parent.
- **Fork** (`forkOf`): A sibling conversation branched from an existing turn so you can explore an alternative implementation without polluting the original thread. Supports native protocol fork where advertised and seamless context-carried fork everywhere else.
- **Archive**: Settled Agents can be archived into read-only storage while preserving full searchable history in **History**. Active or waiting Agents are protected from accidental archiving.
