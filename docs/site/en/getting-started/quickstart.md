---
title: Quick Start
description: Start with npm and a local PWA, open ramulus.app to connect a computer, or download Desktop. Projects and Agents run on the computer you connect.
section: getting-started
order: 2
---

# Quick Start

[简体中文](../../zh-CN/getting-started/quickstart.md)

Start with [npm and a local PWA](#npm), open [ramulus.app](https://ramulus.app) to connect a computer, or download Desktop. Projects and Agents run on the computer you connect.

## npm

With Node.js 24.x (24.22.2 or later) and `tar`, run the [Beta 2 launcher](https://github.com/ramulus-ai/ramulus/releases/tag/npm-v0.1.0-beta.2) to open the Workbench in your browser.

```sh
npx --yes --ignore-scripts ramulus-ai@beta
```

The launcher reuses a connected local Host or downloads and verifies one for macOS (arm64 or x64), Windows x64 or Linux x64 with glibc. Keep the terminal open while the Host runs in the foreground.

**Install the local PWA.** Choose **Settings → General → Install Ramulus** and confirm in your browser. Use the same browser profile and port next time. If `--help` lists `pwa`, `ramulus-ai pwa` can also start a background Host after confirmation. Beta 2 runs in the foreground by default.

Append `serve` to run without a browser. Append `app .` to open the current folder in Desktop or launch its installer.

## Start from ramulus.app

Open [ramulus.app](https://ramulus.app) in your browser or as an installed PWA. Choose **Pair a computer** for an existing invitation. To start on this computer, copy the following command into its terminal instead.

```sh
npx --yes --ignore-scripts ramulus-ai@beta web --pair
```

The local window is ready to use. Add your project folder there.

- **Beta 2** — Open **Device pairing → Create device invitation** and review permissions. On the same computer, use **Add custom address** with the local Workbench address (default `http://127.0.0.1:14317`). Create and copy the invitation, then choose **Pair a computer → Paste invite / file** in the original window.
- In builds with **Connect to ramulus.app**, select it under **Settings → General**, review access to all workspaces and confirm pairing. Allow local network access if prompted.

Use one app icon. The two addresses store separate sessions. In the same browser profile, refresh the original window if needed. To use a phone or tablet, [pair it with a reachable Host](../guides/multi-host-and-relay.md).

## Download Desktop or Android

Choose the [Beta 1 installer](https://github.com/ramulus-ai/ramulus/releases/tag/v0.1.0-beta.1) for your system and processor. Desktop includes the local Host and CLI.

- macOS · Apple Silicon (arm64) / Intel (x64) · `.dmg`
- Windows · x64 · `.exe`
- Linux · x64 · `.AppImage`, `.deb`, `.rpm`
- Android · signed `.apk` · pair with a Host on your computer

The macOS builds lack Apple notarization and the Windows installer is unsigned. Your system may block first launch. See [GitHub Releases](https://github.com/ramulus-ai/ramulus/releases) for checksums and release notes.

## Portable Linux Host · Beta 3

On a server with glibc, download the archive for your CPU and its checksum. Node is included. Run the following in a fresh directory containing just those two files.

- [ARM64 (aarch64)](https://github.com/ramulus-ai/ramulus/releases/download/host-v0.1.0-beta.3/ramulus-ai-host-linux-arm64-gnu-0.1.0-beta.3.tar.gz) · [SHA-256](https://github.com/ramulus-ai/ramulus/releases/download/host-v0.1.0-beta.3/ramulus-ai-host-linux-arm64-gnu-0.1.0-beta.3.tar.gz.sha256)
- [x64 (x86_64)](https://github.com/ramulus-ai/ramulus/releases/download/host-v0.1.0-beta.3/ramulus-ai-host-linux-x64-gnu-0.1.0-beta.3.tar.gz) · [SHA-256](https://github.com/ramulus-ai/ramulus/releases/download/host-v0.1.0-beta.3/ramulus-ai-host-linux-x64-gnu-0.1.0-beta.3.tar.gz.sha256)

```sh
sha256sum -c *.tar.gz.sha256 && tar -xzf ./*.tar.gz && cd ramulus-host && ./ramulus-host
```

Forward port 14317 over SSH as shown below. For the first connection, run `./ramulus-host pair` in the extracted directory in a second SSH session. Open the private link on your computer. Skip the npm steps.

[Server guide](https://github.com/ramulus-ai/ramulus/blob/host-v0.1.0-beta.3/scripts/npm/host/README.md) · [GitHub Releases](https://github.com/ramulus-ai/ramulus/releases/tag/host-v0.1.0-beta.3)

## Linux over SSH

Replace `user@server` with your SSH destination on your computer. After connecting, run the second command on a Linux x64 server with Node and tar as described above.

```sh
ssh -o ExitOnForwardFailure=yes -L 127.0.0.1:14317:127.0.0.1:14317 user@server
```

```sh
npx --yes --ignore-scripts ramulus-ai@beta --port 14317 serve
```

In another SSH session, run the command below. Open only the one-time link starting with `http://127.0.0.1:14317/pair#` in your own browser.

```sh
npx --yes --ignore-scripts ramulus-ai@beta --port 14317 host pair
```

Keep the tunnel open. Leave the public port closed. Return to <http://127.0.0.1:14317> in the same browser. Keep the foreground service running until you stop it with Ctrl+C.

## Prerequisites

**Building from source?** Follow the requirements and step 1 below. If Ramulus is already running, continue with step 2.

| Requirement | Recommended Version | Notes |
| --- | --- | --- |
| **Node.js** | `24.22.2` | Required for the Host runtime and build toolchain |
| **pnpm** | `10.28.1` | Monorepo package manager (`corepack enable`) |
| **Git** | `2.40+` | Required for multi-level Worktree and diff workflows |
| **External Agent CLI** | At least 1 | e.g., `claude`, `codex`, `opencode`, `gemini`, `pi`, or any ACP v1 CLI |
| **Rust toolchain** *(optional)* | Stable | Only needed when rebuilding the native `ramulus-computer` driver from source |

## 1. Install dependencies and launch

```sh
git clone https://github.com/ramulus-ai/ramulus.git
cd ramulus

# Install workspace dependencies
pnpm install --frozen-lockfile

# Launch Desktop and auto-start the local Host (with in-process HTTP hot-swap)
pnpm dev
```

Common launch modes depending on your setup:

| Command | What it starts |
| --- | --- |
| `pnpm dev` | Electron Desktop connected to the managed local Host. |
| `pnpm dev:all` | Two-tier hot-reloading Host together with Desktop (add `--web` to also run Web/H5, or `--takeover` to replace an idle managed Host). |
| `pnpm host` | Foreground local Host service without opening Desktop (ideal for headless Linux servers). |
| `pnpm start:web` | Builds the Web/H5 PWA bundle and starts a Host that serves it. Run `pnpm ramulus host pair` to open a one-time browser pairing link. |
| `pnpm ramulus status` | Verifies that your local Host is reachable and prints authorized workspaces. |

## 2. Complete first-run Onboarding

On [ramulus.app](https://ramulus.app), open **Connect** and enter the Host address and the eight-character code from **Settings › Device pairing** on the computer running Ramulus. You can also paste an invitation or choose **Pair later**. Phones skip the navigation layout step.

On your computer, review these settings during setup or later as needed.

- **Appearance & Typography** — Choose Light or Dark appearance, pick one of six OKLCH palettes (`neutral`, `ramulus`, `paper`, `rose`, `iris`, `slate`), and pick a reading preset (`Balanced`, `Modern Studio`, `Editorial Reading`, `Engineering Dense`, `Large Comfort`).
- **Destination Rail & Layout** — Decide whether the `54px` destination rail stays visible and which destinations (`Workbench`, `Computer`, `History`, `Plans`, `Spec`, `Library`, `Pet`) are pinned.
- **Agent Discovery** — Ramulus automatically probes your `PATH` and standard install locations for supported external Agent CLIs without modifying their config files.
- **Permissions (macOS / Linux)** — Optionally review Screen Recording, Accessibility, Local Network, and Microphone permissions if you plan to use Ramulus Computer, voice dictation, or LAN discovery.

## 3. Connect your first external Agent

If you already use Claude Code, Codex, OpenCode, Gemini CLI, or any other supported CLI in your terminal, **no extra login is required**—Ramulus picks up your native authentication automatically.

Use **Settings › Agents** to check, install or sign in to an Agent. From a source checkout, you can also run the following commands.

```sh
# List all detected executors, versions, and login readiness
pnpm ramulus agents

# Check latest official releases and install an executor via its native channel
pnpm ramulus agents check
pnpm ramulus agents install codex

# Trigger a unified login flow or bind a SecretVault credential
pnpm ramulus agents login claude
```

## 4. Open a Project and run your first turn

1. Press **`⌘O`** (macOS) or **`Ctrl+O`** (Windows/Linux) to import a folder, scan a parent directory for Git repositories, or clone directly from GitHub.
2. Press **`⌘T`** to open a new Agent draft inside that Workspace. Nothing is written to the Host until you submit your first prompt.
3. Pick an **Executor** chip, **Model**, **Thinking Effort / Fast tier**, and **Permission Mode** (`Read-only`, `Always ask`, `Auto`, or `Full access`).
4. Send your prompt. Any tool permission prompt, clarifying question, or native plan emitted by the external Agent renders inline in the conversation thread and relays your decision directly back through the Agent's native protocol.

## Next steps

- Learn how Hosts, Projects, Workspaces, Worktrees, and Agents fit together in [Core Concepts & Work Model](work-model.md).
- Explore all 18 built-in adapters and Custom ACP in [External Agents Overview](../agents/overview.md).
- Pair your phone or another laptop in [Multi-Host & Self-Hosted Relay](../guides/multi-host-and-relay.md).
