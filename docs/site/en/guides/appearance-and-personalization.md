---
title: Appearance, Typography, GenUI & History Search
description: Customize 6 OKLCH palettes, Custom Theme Studio share codes, four-role Typography Studio, interactive GenUI cards, FTS5 History search, and encrypted backups.
section: guides
order: 7
---

# Appearance, Typography, GenUI & History Search

[简体中文](../../zh-CN/guides/appearance-and-personalization.md)

Ramulus is built to feel calm and genuinely pleasant during eight-hour engineering sessions—pairing perceptual color craft with practical retrieval and portability tools.

## Six Curated Palettes & Custom Theme Studio

Open **Settings › Appearance** (or switch palettes directly from the account popover):

- **Six OKLCH-calibrated palettes** in both Light and Dark appearances: `neutral` (Alabaster crisp white & obsidian graphite, default), `ramulus` (celadon-ivory & deep botanical pine), `paper` (archival parchment & warm espresso), `rose` (camellia-ivory & obsidian-plum), `iris` (mist-lavender & twilight indigo), and `slate` (Nordic steel & midnight slate).
- **Concentric Radial View Transition**: Switching palette or appearance expands cleanly outward from the clicked control over `680ms` (instantaneous under `prefers-reduced-motion`).
- **Four-Tier Translucency**: Independently tune window chrome vibrancy and reading-stage translucency (`0–100%`) while preserving crisp contrast and zero-blur fallbacks at `0%` or under `prefers-reduced-transparency`.
- **Custom Theme Studio**: Author up to 24 personal themes from three OKLCH seeds (`base` tint, `accent`, `contrast`), fine-tune 7 individual surface slots with live WCAG AA/AAA contrast auditing and one-click auto-fix, and share themes as compact `ramulus-theme:v1:...` codes.

## Four-Role Typography Studio

Open **Settings › Typography** to tailor four independent font stacks with cross-platform CJK and optional Nerd Font symbol support:

- **UI Chrome** (`--font-sans`), **Prose & Docs** (`--font-prose`), **Code & Diffs** (`--font-mono`), and **Terminal** (`--font-terminal`).
- Choose from zero-overhead native OS stacks, four bundled offline variable fonts (`Inter`, `Newsreader`, `JetBrains Mono`, `Fira Code`), or local system fonts—paired with 5 style presets (`Balanced`, `Modern Studio`, `Editorial Reading`, `Engineering Dense`, `Large Comfort`), tunable reading widths (`680px`–`100%`), and code ligature controls.

## Interactive GenUI Cards

Agents can emit fenced `genui` blocks to render rich charts, visual screenshot showcases, flow diagrams, and structured interactive choice cards inline inside conversations. In packaged Desktop builds, untrusted preview scripts run strictly inside an isolated `ramulus-sandbox://frame/<token>` custom protocol with non-bypassable ceiling CSP (`connect-src 'none'; object-src 'none'; frame-src 'none'`).

## Full-Stack History Search (FTS5 + Multi-Host)

The **History** destination combines SQLite promoted indexes with external-content **FTS5** hybrid search across both Ramulus conversations and streamed native Agent sessions:

```sh
# Search conversations by keywords, workspace, branch, executor, or touched file
pnpm ramulus history search "relay provisioning" --executor codex --file remote-access.ts

# Inspect or export a redacted session transcript to Markdown or JSON
pnpm ramulus history show <session-key-or-agent-id>
pnpm ramulus history export <session-key-or-agent-id> --format markdown --out summary.md
```

## Encrypted Backups (`.ramulus-backup`)

Protect your Host state, Preferences, Library, and Companion memory with **AES-256-GCM** encrypted `.ramulus-backup` snapshots—scheduled locally or synced to any **WebDAV** server in **Settings › System & Data**.
