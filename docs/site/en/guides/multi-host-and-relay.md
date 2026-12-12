---
title: Multi-Host, Mobile Pairing & Self-Hosted Relay
description: Connect Desktop, Tablet, Phone (iOS/Android), instant PWA ramulus.app, and CLI to multiple Hosts with equal capabilities over LAN, Tailscale, or a one-command Docker Noise E2EE Relay.
section: guides
order: 6
---

# Multi-Host, Mobile Pairing & Self-Hosted Relay

[简体中文](../../zh-CN/guides/multi-host-and-relay.md)

From day one, Ramulus was designed to connect **every screen you use** (Desktop, Tablet, iOS/Android phone, H5/Web/PWA, CLI) with **every machine running your Agents** (laptop, home workstation, self-hosted Linux/GPU cloud servers, and upcoming official managed Hosts) through a true **M:N topology**—one unified responsive UI and one authoritative Host contract.

**Using the browser or PWA on the same computer?** Start the local Workbench with the [npm quick start](../getting-started/quickstart.md#npm). To keep using an installed ramulus.app, choose **Connect to ramulus.app** where available, review the computer and scope, then confirm pairing. An invitation containing only loopback works on this computer alone. Phones and tablets need a reachable address or Relay.

## What you can do from Phone, Tablet & `ramulus.app`

Because every surface shares the same Host and `@ramulus/client` contract, switching from your desktop to your phone or the zero-install hosted PWA **[`ramulus.app`](https://ramulus.app)** never reduces you to a basic remote:

- **One-tap approvals & clarifications** — Confirm native tool permissions and answer agent questions the moment they pop up.
- **Browse real workspace files** — Inspect remote directories and source code directly on any paired Host.
- **Rich rendering & live previews** — Read syntax-highlighted code, Markdown, documents, and sandboxed HTML / React artifacts.
- **Interactive Generative UI (`GenUI`)** — Interact with agent-generated charts, option cards, and forms directly on touch screens.
- **Inspect full code diffs** — Review virtualized Git diffs and Worktree changes before merging or pushing.
- **Dispatch & monitor recursive Orchestration Agents** — Start, steer, fork, and track multi-agent DAG workflows—and hand off Browser or virtual Computer sessions when needed.

## Three Transport Routes (Automatic Failover)

When a paired device connects to a remote Host, Ramulus resolves routes automatically in order of locality and latency—delivering crisp, multiplexed synchronization with zero plaintext exposed on relays:

1. **LAN (Bonjour)** — Direct private-network connection (~1 ms) on the same Wi-Fi or local subnet.
2. **Tailscale** — Direct WireGuard mesh route across your private workstations and cloud servers.
3. **Self-Hosted E2EE Relay (`@ramulus/relay`)** — Zero-trust encrypted WebSocket tunnel over the public internet using the **Noise protocol** (`@ramulus/relay-transport` / `ramulus-relay-v2` single-WS multiplexing with inline small frames). The Relay only forwards opaque encrypted frames and never sees plaintext HTTP requests, tokens, transcripts, files, or screen streams.

Override route preference anytime per Host:

```sh
pnpm ramulus host use studio --route auto      # LAN -> Tailscale -> Relay
pnpm ramulus host use studio --route tailscale # Pin a specific route
```

## Pairing Another Device, Tablet or Phone

Every invitation is explicitly scoped with least-privilege workspaces and capabilities—never all-or-nothing:

```sh
# 1. On the Host machine: issue a scoped one-time invitation
pnpm ramulus host invite \
  --workspace ws-abc123 \
  --capability read \
  --relay

# 2. On the receiving machine (CLI): inspect Host Ed25519 fingerprint and confirm
pnpm ramulus host add studio --invite-stdin < invitation.txt
pnpm ramulus host add --confirm <review-id>

# 3. Audit or revoke paired devices at any time on the issuing Host
pnpm ramulus host devices --json
pnpm ramulus host revoke <grant-id>
```

On Mobile, Tablet, `ramulus.app`, or Desktop UI, open **Settings › Host & Connections** to scan the QR code or paste an invitation directly.

## One-Command Self-Hosted Relay (Available Today)

Deploy your own E2EE Relay today to connect **multi-Client × multi-Host** over the public internet—with automatic Let's Encrypt TLS (via Caddy) and optional zero-install Mobile Web/H5/PWA shell (`https://relay.yourdomain.com/invite#<payload>`):

```sh
RELAY_DOMAIN=relay.yourdomain.com \
RAMULUS_RELAY_MASTER_SECRET="$(openssl rand -base64 36 | tr '+/' '-_' | tr -d '=')" \
RAMULUS_RELAY_ENROLLMENT_KEY="your-private-enrollment-key" \
docker compose -f apps/relay/docker-compose.yml up -d --build
```

- **Stateless Ed25519 auto-provisioning**: No database required. Hosts sign `POST /v1/provision` with their Ed25519 identity key to receive deterministic credentials that survive Relay restarts.
- **Instant Web / H5 / PWA Workbench**: Open [ramulus.app](https://ramulus.app) from any phone, tablet, or desktop browser (or self-host with `RAMULUS_RELAY_WEB_DIST` enabled) to scan a Host QR code and connect over Noise E2EE—no Tailscale or native store install required.
- **Zero-Ops Ramulus Cloud & Planned Cloud Scheduling**: Don't want to manage a VPS, domain, or APNs/FCM push certificates—or looking forward to 24/7 cloud-hosted Hosts and cloud task scheduling? Explore [Ramulus Cloud](https://ramulus.dev/cloud/). You can switch freely between self-hosted Relay and Cloud anytime.

## Cross-Host Agent Delegation

With an operator-approved `PeerHostBinding` (`ramulus host peer add`), a coordinator Agent on your laptop can recursively delegate work to a Workspace on a remote build server or cloud Host while honoring zero-trust allowlists (`--allow-peer <host-id>`):

```sh
pnpm ramulus agent create \
  --profile coordinator \
  --allow-peer host-linux-gpu \
  --workspace ws-local \
  --executor codex
```
