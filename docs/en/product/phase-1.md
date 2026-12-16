# Phase 1

[简体中文](../../zh-CN/product/phase-1.md) · [Documentation](../index.md) · [Overview](overview.md)

Phase 1 delivers three pillars across all client surfaces:

1. **Native Agent integration** — 21 built-in external Agent adapters (Codex, Claude Code, Pi, and 18 built-in ACP v1 adapters) and Custom ACP Agent support through each runtime's native protocol, including native permissions, questions, plans, titles, slash commands, and subagent visibility. The built-in `ramulus` Agent harness (`@ramulus/engine`) is currently disconnected from product surfaces and preserved in-repo for potential future reactivation. [Agent integration](../architecture/agent-integration.md) · [Native capabilities](../architecture/native-capabilities.md)
2. **A full-featured Workbench and execution loop** — Projects, Workspaces, multi-level Git Worktrees, Agents, multi-Agent orchestration, embedded Ramulus Browser, Ramulus Computer desktop control, Spec, History, Plans, Library, and Companion.
3. **Every client surface with first-class bilingual i18n** — Desktop (Electron), Mobile (Capacitor iOS/Android), Web/H5 (PWA), and `ramulus` CLI sharing one Host + Client SDK contract, multi-Host pairing (LAN, Tailscale, self-hosted Relay), and full `zh-CN` / `en` + `"system"` localization. [Clients](../architecture/clients.md) · [Internationalization](../engineering/i18n.md)

## Scope

### Host and contract

- Host service (Hono + SQLite with automatic sequential forward migrations from schema `v17`, currently `v25`): Projects, Workspaces, Worktrees, Agents, conversations, event log, permission/question records, command receipts, History search index, Spec/Knowledge index, Plans scheduler, Library, Companion, Browser coordinator, and Computer coordinator.
- HTTP commands and SSE observation; local access token; device/browser pairing; multi-Host connectivity over LAN, Tailscale, and self-hosted Relay; local Host supervisor (`@ramulus/host-service`). [Clients](../architecture/clients.md)
- Client SDK: typed commands, SSE subscription, multi-Host `HostDirectory`, IndexedDB offline projections, and read models for the tree and conversations.

### Agents

- Adapters: 21 built-in external Agent adapters — Codex (`app-server`), Claude Code (`stream-json`), Pi (`rpc`), and 18 built-in ACP v1 adapters (OpenCode, Gemini CLI, Copilot CLI, Cline, Grok Build, Qoder, Goose, Oh My Pi, DeepSeek Harness, Devin, Antigravity, Kiro, Kimi Code, CodeBuddy, Hermes Agent, Kilo, Factory Droid and MiniMax Code) — plus Custom ACP Agents (including official ACP Registry installs). *(The built-in `@ramulus/engine` harness is currently disconnected from Host wiring and all UI/CLI surfaces, and preserved in-repo for future consideration.)*
- Discovery: installed status, version, login state, model catalog, reasoning effort, native slash commands, and native session discovery/import.
- Software management: check official releases and explicitly install, upgrade, or roll back Host-managed executables. External executables stay under their original package manager.
- Start, resume, send, stream, steer/queue, cancel, fork / context carry, executor switch, compact, native code review, answer permission/question, plan updates, subagent visibility, native titles, and unknown-turn handling.

### Workbench

- Sidebar: Project → Workspace / multi-level Worktree → Agent tree (with cross-Host `CompositeProject` grouping), filter, status segment, new Agent ⌘T, open folder ⌘O.
- Creation: multi-source Project/Workspace import (local multi-pick, root scan, GitHub clone, new folder), new-Agent draft with executor chip (nothing created before first send), and Worktree creation/transfer.
- Conversation: user/prose/think/tools/edit/plan/approval/question/subagent/delegation/worktree_op/report/genui/fail/unknownTurn/live/note entries, turn folding, receipts, stop, follow-up queue, and sandboxed GenUI interactive cards.
- Composer: editor, executor chip, native model + reasoning/fast-tier chips, 4-mode permission chip (Read-only / Always ask / Auto / Full access) mapped to native modes, `@file` mentions, image/file attachments, voice dictation, and `/` slash commands.
- Tabs: Agent conversation, new-Agent draft, Context Inspector, file viewer, Git diff / Worktree diff, terminal (xterm.js), embedded Ramulus Browser (`desktop_bridge`, `headless_cdp`, DevTools, Co-Pilot, and remote canvas handoff — [Browser architecture](../architecture/browser.md)), Ramulus Computer live window and display streaming ([Computer control](../architecture/computer-control.md)), Coordination Graph, and Project detail.
- File viewer: searchable source (CodeMirror), Markdown and static HTML reading views, CSV/TSV tables, zoomable images, audio and video playback, PDF pages, DOCX documents, XLSX worksheets, and PPTX slide text.
- Right sidebar: Files, Changes (staging, unstaging, discarding, committing, and Worktree Sync/Merge/Push & PR delivery), and Agent structure / lineage.

### Shell and destinations

- Customizable destination rail (`Workbench`, `Computer`, `History`, `Plans`, `Spec`, `Library`), plus `Companion` item and account/host menu; ⌘1–⌘6 (and customizable shortcuts).
- Destination sidebar, title bar with crumb and Host chip, back/forward, sidebar toggles ⌘B / ⌘L.
- Window groups: tabs, split right/down ⌘D / ⇧⌘D, drag to reorder/split, close group ⇧⌘W, reopen closed tabs.
- Command palette ⌘K (with paste-any-ID/URI jump and bilingual language switching) and file mode ⌘P.
- Four-tier responsive shell (`wide`, `medium-dock`, `medium-sheet`, `mobile` Master–Detail with draggable `BottomSheet`) across Desktop (`1440×900`), Tablet (`820×1180`), and Phone (`390×844`).
- Six curated palettes (`neutral`, `ramulus`, `paper`, `rose`, `iris`, `slate`) plus Custom Theme Studio (OKLCH generator & share codes), light/dark/system appearances, radial View Transitions, and four-tier translucency.
- Full Settings pages grouped under Preferences (General, Appearance, Typography, Voice, Editor & Terminal, Shortcuts), Device & Connections (Host & Connections, Pairing & Peers), AI & Capabilities (Accounts, Agents, Agent Permissions, Usage, Computer), System & Maintenance (System Doctor & Data, System Permissions), and About.
- All destinations shipped end to end: `Workbench`, `Computer`, `History`, `Plans`, `Spec`, `Library` (Instructions, MCP servers, Skills, Profiles, Suites, Hooks, Native Sync), and `Companion`.

### Clients and i18n

- **Desktop (`apps/desktop`)**: Electron shell mounting the shared Workbench, local Host supervisor, tray/menu bar, Quick Entry, embedded `<webview>` Browser controller, and native updater.
- **Mobile (`apps/mobile`)**: Capacitor 8.6.0 iOS/Android shell with native biometric, push, share, haptics, and camera integrations, mobile gesture cursor for Computer, and remote canvas handoff for Browser.
- **Web/H5 (`apps/web`)**: Vite PWA build served by the Host with offline Service Worker precaching (including lazy locale chunks) and browser pairing.
- **CLI (`apps/cli`)**: `ramulus` CLI over `@ramulus/client` supporting localized human terminal output, deterministic `--json` envelopes, Pinned Agent Mode, and exit codes `0–6`.
- **Internationalization (`@ramulus/i18n`)**: `zh-CN` and `en` plus `"system"` auto-detection across Workbench, Desktop, Mobile, Web/H5, Host boundaries, and CLI. [Internationalization](../engineering/i18n.md)

## Beyond phase 1

Ramulus is a public open-source project maintained by the community. Phase 1 describes product capabilities. Public npm packages, app stores and hosted services have separate [distribution procedures](../engineering/releases.md). Self-hosted Relay remains in scope.

## Milestones

| # | Milestone | Done when |
| --- | --- | --- |
| M1 | Core schemas + Host + Client SDK | Clients create Projects/Workspaces, recover command receipts, and observe live state over HTTP/SSE |
| M2 | Native Agent adapters | All 21 built-in external adapters and Custom ACP pass protocol tests and live opt-in checks (built-in `@ramulus/engine` harness is currently disconnected from product surfaces) |
| M3 | Responsive Workbench, Destinations & i18n | All destinations, splits, palette, responsive tiers, and bilingual `zh-CN`/`en` surfaces pass verification |
| M4 | End-to-end Conversations, Orchestration, Browser & Computer | Real Agent turns, native permissions/questions, Worktree/DAG orchestration, Ramulus Browser, and Ramulus Computer run cleanly and survive Host restarts |
| M5 | Desktop, Mobile, Web/H5, CLI & Multi-Host Relay | The same Workbench and Host contract run across Electron Desktop, Capacitor Mobile, Web/H5 PWA, `ramulus` CLI, and paired remote Hosts |
