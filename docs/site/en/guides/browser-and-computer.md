---
title: Ramulus Browser & Computer Control
description: Automate web pages with Ramulus Browser and control existing native windows and displays with Ramulus Computer.
section: guides
order: 5
---

# Ramulus Browser & Computer Control

[简体中文](../../zh-CN/guides/browser-and-computer.md)

Coding agents don't stop at terminal tests. Ramulus integrates **Ramulus Browser** and **Ramulus Computer** directly into the Host so both you and your Agents can inspect live UIs, reproduce visual bugs, verify layouts across viewports, and hand off logins or native OS dialogs smoothly.

## Ramulus Browser

The Host uses one of two browser backends:

- **`desktop_bridge`** — Sandboxed Electron `<webview>` guests inside Desktop (`persist:ramulus-browser-*` partitions, stripped guest preloads, no Node access) with DevTools, live element inspection, local dev-server discovery, and cookie/bookmark import.
- **`headless_cdp`** — Fast, isolated Chromium CDP sessions for headless servers, automated UI checks, DOM/console/network telemetry, and screenshots.

Key capabilities available to both Workbench UI and `ramulus browser` CLI:

- **Compact `@eN` interactive snapshots** and batched actions (`click`, `type`, `select`, `wait`, `screenshot`, console & network capture).
- **Co-Pilot & Mobile Canvas Handoff**: Watch an Agent drive a page in real time or take over smoothly from Desktop or Mobile when an interactive login, 2FA, or visual check needs a human.

## Ramulus Computer (MIT Rust Native Driver)

**Ramulus Computer** (`native/computer/`, MIT licensed, forked from [`trycua/cua`](https://github.com/trycua/cua)'s `libs/cua-driver/rust` core) gives Agents and paired remote devices structured, safe control over native macOS, Windows, and Linux applications:

- **Select the target**: Run `ramulus computer targets --json`. Match the window by app, title and ID. Share a whole display only if you need everything on it.
- **Background-First Accessibility (AX) Input**: Inspect native accessibility trees and act via snapshot-bound tokens, menus, or exact window geometry before ever touching foreground input.
- **Three-Path Live Media Streaming**: Watch and interact with a window or display at up to 120 FPS (H.264 / WebSocket / ABR HTTP) from Desktop, Web/H5, or Phone with a dedicated **mobile gesture cursor**.
- **Hard Safety Guardrails**:
  - Lease-based human/Agent control (`ramulus computer control take` / `release`) with `geometryEpoch` guards.
  - Automatic password/sensitive-field blocking and physical display privacy curtain (human-only toggle).
  - Instant **Emergency Stop** and **Human Handoff** resume strictly reserved for human operators.
  - MP4 session recording for auditable GUI automation verification.

### Upstream Attribution

The cross-platform Rust driver under `native/computer/` originates as an independent MIT-licensed fork of [`trycua/cua`](https://github.com/trycua/cua) (`libs/cua-driver/rust`, Copyright (c) 2025 Cua AI, Inc.) and builds Ramulus's streaming, control, and Workbench layers on top. Full upstream MIT copyright notices are preserved in [`THIRD_PARTY_NOTICES.md`](https://github.com/ramulus-ai/ramulus/blob/main/THIRD_PARTY_NOTICES.md). Ramulus is an independent open-source project and is not affiliated with or endorsed by Cua AI, Inc.
